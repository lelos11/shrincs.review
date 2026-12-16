import { AUTO_REVIEW_VERDICTS, SEVERITIES } from "@shrincs/checker";
import type { OrchestratorCredentialResponse } from "@shrincs/checker/internal-dto";
import { HEADER_DELIVERY, HEADER_SIGNATURE, HEADER_SIGNATURE_V2, HEADER_TIMESTAMP } from "@shrincs/checker/internal-hmac";
import { Context, Effect, Layer, Schema } from "effect";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint as Endpoint, HttpApiGroup } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { createSession } from "./auth.ts";
import { effectiveDesignations } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import {
  CurrentRequest, INTERNAL_BODY_LIMIT, PUBLIC_BODY_LIMIT, attemptSync, checkedOutput,
  finishRequest, jsonReply, parseJsonObject, readBody, type TaskRequest,
} from "./http-boundary.ts";
import { approverInvolvement, reassignableLeases } from "./internal.ts";
import { settleLease, sweepIfStale } from "./leases.ts";
import { mutationErrors as error } from "./mutation-boundary.ts";
import { consumeQuota, handleEvent, heldIds, recordDelivery, verifyHmac, verifyLease } from "./ops.ts";
import { publicPerson, type PersonRow } from "./people.ts";
import { ApiError, DAY, MIN, iso } from "./util.ts";

const optionalHeader = Schema.optionalKey(Schema.String);
const headers = {
  [HEADER_TIMESTAMP]: optionalHeader,
  [HEADER_DELIVERY]: optionalHeader,
  [HEADER_SIGNATURE]: optionalHeader,
  [HEADER_SIGNATURE_V2]: optionalHeader,
};
const queryValue = Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)]));
const strings = Schema.Array(Schema.String);
const people = Schema.Array(Schema.Number);
const quotaIdentity = Schema.Struct({ job_id: Schema.String, person: Schema.Number });
const quotaInput = Schema.Struct({
  ...quotaIdentity.fields, job_type: Schema.optionalKey(Schema.String),
  pr: Schema.optionalKey(Schema.Number), head_sha: Schema.optionalKey(Schema.String),
});
const quota = Schema.Struct({
  job_id: Schema.String, allowed: Schema.Boolean, reason: Schema.String, remaining: Schema.Number,
  replayed: Schema.optionalKey(Schema.Boolean),
});
const involvement = Schema.Struct({
  pr: Schema.Number, authors: people, approvers: Schema.Array(Schema.Struct({
    user_id: Schema.Number, known: Schema.Boolean, tier: Schema.String, maintainer: Schema.Boolean,
    involved: Schema.Boolean, reasons: strings,
  })),
});
const verification = Schema.Struct({
  lease: Schema.String, valid: Schema.Boolean, reason: Schema.String, state: Schema.optionalKey(Schema.String),
  in_grace: Schema.optionalKey(Schema.Boolean), holder: Schema.optionalKey(Schema.Number),
  holder_tier: Schema.optionalKey(Schema.String), kind: Schema.optionalKey(Schema.String), task: Schema.optionalKey(Schema.String),
  reserved_ids: Schema.optionalKey(strings), holder_reserved_ids: Schema.optionalKey(strings),
  subject: Schema.optionalKey(Schema.NullOr(Schema.String)), subject_round: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
const heldIdsSchema = Schema.Struct({
  holder: Schema.Number,
  reserved_ids: strings,
});
const page = Schema.Struct({
  leases: Schema.Array(Schema.Struct({
    id: Schema.String, task: Schema.String, slot: Schema.Number, kind: Schema.String, state: Schema.Literals(["expired", "released"]),
    reassigned: Schema.Boolean, release_reason: Schema.NullOr(Schema.String), ended_at: Schema.NullOr(Schema.String),
  })),
  next_after: Schema.NullOr(Schema.String),
});
const runInput = Schema.Struct({ run_id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)) });
const credential = Schema.Struct({ delivery: Schema.String, access_token: Schema.String, expires_at: Schema.String, session_id: Schema.String });
const event = Schema.StructWithRest(Schema.Struct({
  type: Schema.Literals([
    "pr.opened", "pr.synchronized", "pr.closed", "pr.merged", "pr.checks", "lease.link", "push", "ledger.post",
    "ledger.reverse", "review.result", "auto-review.result", "question.needs-expert", "orchestrator.run",
  ]),
}), [Schema.Record(Schema.String, Schema.Json)]);
const receipt = Schema.Struct({ delivery: Schema.String, result: Schema.JsonObject });
const peopleList = Schema.Struct({ people: Schema.Array(Schema.JsonObject) });
const designation = Schema.Struct({
  object: Schema.String,
  verdict: Schema.Literals(AUTO_REVIEW_VERDICTS),
  severity: Schema.NullOr(Schema.Literals(SEVERITIES)),
  duplicate_of: Schema.NullOr(Schema.String),
  effect: Schema.Literals(["decides", "provisional"]),
  confirmed: Schema.Boolean,
  at: Schema.String,
  accepted_since: Schema.optionalKey(Schema.String),
  proof_related: Schema.optionalKey(Schema.Boolean),
  prover_verified: Schema.optionalKey(Schema.Boolean),
  confidence: Schema.optionalKey(Schema.Number),
  unverified_execution: Schema.optionalKey(Schema.Boolean),
});
const designationsList = Schema.Struct({ designations: Schema.Array(designation) });

/** HMAC headers are checked after size limits, never by the router's automatic decoders. */
export const api = HttpApi.make("InternalApi").add(HttpApiGroup.make("internal").add(
  Endpoint.post("events", "/internal/events", { headers, payload: event, success: receipt, error }),
  Endpoint.post("consume", "/internal/quotas/consume", { headers, payload: quotaInput, success: quota, error }),
  Endpoint.get("verify", "/internal/leases/verify", {
    headers, query: { lease: queryValue, holder: queryValue, finding: queryValue }, success: verification, error,
  }),
  Endpoint.get("heldIds", "/internal/ids/held", {
    headers, query: { holder: queryValue }, success: heldIdsSchema, error,
  }),
  Endpoint.get("people", "/internal/people", { headers, success: peopleList, error }),
  Endpoint.get("designations", "/internal/designations", { headers, success: designationsList, error }),
  Endpoint.post("involvement", "/internal/approvals/involvement", {
    headers, payload: Schema.Struct({ pr: Schema.Number, author: Schema.Number, approvers: people, co_authors: Schema.optionalKey(people) }),
    success: involvement, error,
  }),
  Endpoint.get("reassignable", "/internal/leases/reassignable", {
    headers, query: { after: queryValue, limit: queryValue }, success: page, error,
  }),
  Endpoint.post("credential", "/internal/orchestrator/credential", { headers, payload: runInput, success: credential, error }),
));

/**
 * How long one answer of GET /internal/people serves every caller. It was the API's most requested route (several calls
 * a second) and projected every contributor each time. The PR gate, its caller, keeps the list for 60 seconds itself.
 */
const PEOPLE_CACHE_MS = 5_000;

function makeInternal(ctx: Ctx) {
  let peopleReply: ReturnType<typeof jsonReply> | undefined;
  let peopleAt = 0;
  const verify = (c: TaskRequest, raw: string) =>
    verifyHmac(
      ctx,
      {
        timestamp: c.headers[HEADER_TIMESTAMP],
        delivery: c.headers[HEADER_DELIVERY],
        signature: c.headers[HEADER_SIGNATURE],
        signatureV2: c.headers[HEADER_SIGNATURE_V2],
      },
      raw,
      { dedupe: false, req: { method: c.request.method, pathWithQuery: c.rawPathWithQuery } },
    );
  const signedBody = Effect.fnUntraced(function* (limit: number) {
    const c = yield* CurrentRequest;
    const raw = yield* readBody(c, limit);
    const delivery = yield* attemptSync(() => verify(c, raw));
    const body = yield* parseJsonObject(raw);
    return { delivery, body };
  });
  const signedQuery = Effect.gen(function* () {
    const c = yield* CurrentRequest;
    return yield* attemptSync(() => {
      verify(c, "");
      return (name: string) => c.query.get(name) ?? undefined;
    });
  });
  const decodeRun = Schema.decodeUnknownEffect(runInput);
  const hasQuotaIdentity = Schema.is(quotaIdentity);
  const checkReceipt = checkedOutput(receipt);
  const checkPeople = checkedOutput(peopleList);
  const checkDesignations = checkedOutput(designationsList);
  const checkQuota = checkedOutput(quota);
  const checkInvolvement = checkedOutput(involvement);
  const checkVerification = checkedOutput(verification);
  const checkHeldIds = checkedOutput(heldIdsSchema);
  const checkPage = checkedOutput(page);
  const checkCredential = checkedOutput(credential);
  return {
    events: Effect.gen(function* () {
      const { delivery, body } = yield* signedBody(INTERNAL_BODY_LIMIT);
      return yield* attemptSync(() => {
        recordDelivery(ctx, delivery);
        // A duplicate must never release another request's claim. Include serialization in the retry boundary.
        try {
          return jsonReply(checkReceipt({ delivery, result: handleEvent(ctx, body, `delivery:${delivery}`) }));
        } catch (e) {
          runSqlSync(
            ctx.db,
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM deliveries WHERE id = ${delivery}`;
            }),
          );
          throw e;
        }
      });
    }),
    consume: Effect.gen(function* () {
      const { delivery, body } = yield* signedBody(PUBLIC_BODY_LIMIT);
      return yield* attemptSync(() => {
        recordDelivery(ctx, delivery);
        if (!hasQuotaIdentity(body)) throw new ApiError("invalid-input", "job_id, person");
        return checkQuota(consumeQuota(ctx, body, `delivery:${delivery}`));
      });
    }),
    involvement: Effect.gen(function* () {
      const { body } = yield* signedBody(PUBLIC_BODY_LIMIT);
      return yield* attemptSync(() => checkInvolvement(approverInvolvement(ctx, body)));
    }),
    verify: Effect.gen(function* () {
      const q = yield* signedQuery;
      return yield* attemptSync(() => {
        // The gate checks one lease per PR: settle that lease only (as a sweep would), not every active lease.
        const lease = q("lease");
        if (lease) settleLease(ctx, lease);
        return checkVerification(verifyLease(ctx, { lease: q("lease"), holder: q("holder"), finding: q("finding") }));
      });
    }),
    heldIds: Effect.gen(function* () {
      const q = yield* signedQuery;
      return yield* attemptSync(() => checkHeldIds(heldIds(ctx, { holder: q("holder") })));
    }),
    people: Effect.gen(function* () {
      yield* signedQuery;
      return yield* attemptSync(() => {
        const now = ctx.now().getTime();
        const age = now - peopleAt;
        if (peopleReply && age >= 0 && age < PEOPLE_CACHE_MS) return peopleReply;
        const rows = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<PersonRow>`SELECT * FROM people ORDER BY id`;
          }),
        );
        peopleReply = jsonReply(checkPeople({ people: rows.map((p) => publicPerson(ctx, p)) }));
        peopleAt = now;
        return peopleReply;
      });
    }),
    designations: Effect.gen(function* () {
      yield* signedQuery;
      return yield* attemptSync(() => checkDesignations({ designations: effectiveDesignations(ctx) }));
    }),
    reassignable: Effect.gen(function* () {
      const q = yield* signedQuery;
      return yield* attemptSync(() => {
        sweepIfStale(ctx);
        return checkPage(reassignableLeases(ctx, { after: q("after"), limit: q("limit") }));
      });
    }),
    credential: Effect.gen(function* () {
      const { delivery, body } = yield* signedBody(PUBLIC_BODY_LIMIT);
      yield* attemptSync(() => recordDelivery(ctx, delivery));
      const { run_id } = yield* decodeRun(body).pipe(Effect.mapError(() => new ApiError("invalid-input", "run_id")));
      return yield* attemptSync(() => {
        const since = iso(new Date(ctx.now().getTime() - DAY));
        const recent = runSqlRead(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM orchestrator_credentials WHERE at > ${since}`;
            return row?.n ?? 0;
          }),
        );
        if (recent >= 60) throw new ApiError("rate-limited", "orchestrator-credentials-per-day", 3600);
        const at = iso(ctx.now());
        const ins = runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return (yield* sql`INSERT OR IGNORE INTO orchestrator_credentials (run_id, at) VALUES (${run_id}, ${at})`.raw) as { changes: number | bigint };
          }),
        );
        if (Number(ins.changes) === 0) throw new ApiError("idempotency-conflict", "credential-already-issued-for-run", undefined, 409);
        const t = createSession(ctx, 0, "orchestrator", "run", { runId: run_id, ttlMs: ctx.config.orchestratorRunMinutes * MIN });
        return checkCredential({
          delivery, access_token: t.access_token, expires_at: t.access_expires_at, session_id: t.session_id,
        } satisfies OrchestratorCredentialResponse);
      });
    }),
  };
}
const Internal = Context.Service<ReturnType<typeof makeInternal>>("TaskApi.Internal");

/** Signed GETs and involvement never consume a delivery. */
export const layer = (ctx: Ctx) => HttpApiBuilder.layer(api).pipe(
  Layer.provide(HttpApiBuilder.group(api, "internal", (handlers) => Effect.gen(function* () {
    const service = yield* Internal;
    return handlers
      .handleRaw("events", () => finishRequest(service.events))
      .handleRaw("consume", () => finishRequest(Effect.map(service.consume, jsonReply)))
      .handleRaw("involvement", () => finishRequest(Effect.map(service.involvement, jsonReply)))
      .handleRaw("verify", () => finishRequest(Effect.map(service.verify, jsonReply)))
      .handleRaw("heldIds", () => finishRequest(Effect.map(service.heldIds, jsonReply)))
      .handleRaw("people", () => finishRequest(service.people))
      .handleRaw("designations", () => finishRequest(Effect.map(service.designations, jsonReply)))
      .handleRaw("reassignable", () => finishRequest(Effect.map(service.reassignable, jsonReply)))
      .handleRaw("credential", () => finishRequest(Effect.map(service.credential, jsonReply)));
  }))),
  Layer.provide(Layer.succeed(Internal, makeInternal(ctx))),
);
