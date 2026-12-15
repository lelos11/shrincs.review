// Automatic AI review and designation (ADR 0035). The API owns the queue, the hard budget, the designation and its
// effect; the `auto-reviewer` Lambda (infra/lambdas/auto-reviewer) owns the excerpt fetch and the model call.
//
//   import of main -> enqueue (one job per object and content hash; the first import after enabling records the
//   backlog without queueing it: `shrincs-admin auto-review backfill` queues that)
//   sweep (every 30 s) -> dispatch: reserve the per-item worst case against the day and month caps, then invoke the
//   Lambda asynchronously (InvocationType Event, over the egress proxy as in ADR 0034)
//   Lambda -> POST /internal/events {type: "auto-review.result"} (HMAC) -> applyResult: validate again, store the
//   designation, settle spend, audit, then re-settle the ledger and re-check tiers.
//
// Dispatch has no inline retry. An explicit transient refusal is eligible for the next sweep; a permanent
// payload rejection fails without charging this attempt. ALERT auto-review-failed with kind "uncertain" means the Event
// may have been accepted: leave it dispatched, count its reservation, and allow a late result until normal
// expiry books the worst case. Only an operator can retry after expiry. This protects local accounting,
// not exactly-once Lambda execution (asynchronous delivery can itself duplicate events).
//
// Off switch: AUTO_REVIEW=0 (or no AUTO_REVIEW_FUNCTION_NAME): nothing is queued, dispatched or invoked; stored
// designations keep their effect until a maintainer clears them (`auto-review clear`).
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import {
  classifyReviews, currentRound, designationEffect, isSharedRecord, designationRequiresConfirmation, hasUnverifiedExecutionCaveat, isProofRelated, deriveFinding, deriveNodeStatus, envelope, parseAutoReviewOutput,
  type AutoReviewJob, type AutoReviewKind, type AutoReviewSwarmReview, type CitationRef, type DeriveContext, type Designation, type FindingBundle, type RecordFile, type RepoContent, type ReviewFrontMatter, type Severity,
} from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { tx } from "./db.ts";
import { promotedMisalignmentDesignations } from "./graveyard-mission.ts";
import { settleLedger } from "./settle.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { deriveCtxWithoutDesignations, memoizedReads, refreshAllTiers } from "./tasks.ts";
import { ApiError, iso } from "./util.ts";

// Owner decision 2026-12-13: $2,000 a day (raised from $500; $50 initially) and $30,000 a month so auto-review can
// triage high PR volume without throttling on budget.
export const AUTO_REVIEW_LIMITS = { perItemUsd: 2, perDayUsd: 2000, perMonthUsd: 30000 } as const;
/** The auto-reviewer's panel, cheapest first (owner decision 2026-12-14). The Lambda's AUTO_REVIEW_MODELS wins. */
export const DEFAULT_AUTO_REVIEW_MODEL = "global.amazon.ergo-1.0,global.xai.grok-4.7,global.moonshotai.kimi-k3.1";
const M = 1_000_000;
/** Max jobs dispatched per sweep (bounded by maxInFlight backpressure). */
const DISPATCH_PER_SWEEP = 15;
/** Default in-flight cap matching Lambda reserved_concurrency so async invocations never pile up into 20-min timeouts. */
export const DEFAULT_MAX_IN_FLIGHT = 20;
/** Max serialized async Lambda Event payload size (AWS hard cap is 256 KiB; leave headroom). */
const MAX_LAMBDA_EVENT_BYTES = 240_000;
/** A dispatched job with no result after this long is failed (the Lambda timeout is 10 minutes). */
const DISPATCH_TIMEOUT_MS = 20 * 60_000;

export interface AutoReviewRuntime {
  functionName: string;
  model: string;
  invoke(functionName: string, payload: AutoReviewJob, signal?: AbortSignal): Promise<void>;
  limits?: { perItemUsd: number; perDayUsd: number; perMonthUsd: number };
  /** Max concurrent dispatched jobs in flight (default DEFAULT_MAX_IN_FLIGHT = 20). */
  maxInFlight?: number;
  /** Optional server hook: trigger an immediate dispatch sweep when a job finishes. */
  onResult?: () => void;
  /** Optional server hook: coalesce/debounce resettle() off the /internal/events request path. */
  scheduleResettle?: (requestId: string) => void;
  log?: (line: string) => void;
}

export function autoReviewEnabled(env: Record<string, string | undefined>): { functionName: string; model: string; maxInFlight: number } | null {
  if (env.AUTO_REVIEW === "0") return null;
  const fn = env.AUTO_REVIEW_FUNCTION_NAME?.trim();
  if (!fn) return null;
  const parsed = Number(env.AUTO_REVIEW_MAX_IN_FLIGHT);
  const maxInFlight = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DEFAULT_MAX_IN_FLIGHT;
  return { functionName: fn, model: env.AUTO_REVIEW_MODELS?.trim() || env.AUTO_REVIEW_MODEL?.trim() || DEFAULT_AUTO_REVIEW_MODEL, maxInFlight };
}

interface JobRow {
  id: string;
  kind: AutoReviewKind;
  object: string;
  content_hash: string;
  state: string;
  attempts: number;
  reserved_micros: number;
  actual_micros: number;
  day: string | null;
  month: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  /** Hash of the finding record alone (`findingContentHash`) as sent at the latest dispatch; null for objects and older rows. */
  finding_hash: string | null;
}

export interface DesignationRow {
  object: string;
  kind: AutoReviewKind;
  job: string;
  content_hash: string;
  verdict: Designation["verdict"];
  severity: Severity | null;
  confidence: number;
  duplicate_of: string | null;
  citations: string;
  reasoning: string;
  model: string;
  cost_micros: number;
  effect: Designation["effect"];
  confirmed_by: string | null;
  confirmed_at: string | null;
  at: string;
  proof_related: number;
  prover_verified_by: string | null;
  prover_verified_at: string | null;
  prover_evidence: string | null;
  /** Hash of the finding record the designation judged (`findingContentHash`); null for objects and older rows. */
  finding_hash: string | null;
}

const log = (ctx: Ctx, line: string) => (ctx.autoReview?.log ?? ((l: string) => console.log(l)))(line);

type SqlWriteResult = { changes: number | bigint; lastInsertRowid: number | bigint };

interface DesignationUpsert {
  readonly object: string;
  readonly kind: string;
  readonly job: string;
  readonly content_hash: string;
  readonly verdict: string;
  readonly severity: string | null;
  readonly confidence: number;
  readonly duplicate_of: string | null;
  readonly citations: string;
  readonly reasoning: string;
  readonly model: string;
  readonly cost_micros: number;
  readonly effect: string;
  readonly at: string;
  readonly proof_related: 0 | 1;
  readonly finding_hash: string | null;
}

/**
 * Insert or update a designation. A maintainer's confirmation survives a later automatic review of the same item
 * (its content hash changed, for example when a review of it merged) as long as that review reaches the same verdict,
 * severity and effect. A different verdict or severity drops it, and a maintainer has to confirm again. The live path
 * and the audit replay share this rule, so a rebuilt database agrees with the running one.
 *
 * `at` follows the same rule: a re-review that reaches the same verdict, severity and effect keeps the original `at`.
 * Reviews merged after a designation re-queue the automatic review; if each unchanged re-designation moved `at` past
 * them, no review could ever be "created after the designation" and peer overturns would never count.
 */
function upsertDesignation(sql: SqlClient.SqlClient, d: DesignationUpsert) {
  return sql`INSERT INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related, finding_hash)
    VALUES (${d.object}, ${d.kind}, ${d.job}, ${d.content_hash}, ${d.verdict}, ${d.severity}, ${d.confidence}, ${d.duplicate_of}, ${d.citations}, ${d.reasoning}, ${d.model}, ${d.cost_micros}, ${d.effect}, NULL, NULL, ${d.at}, ${d.proof_related}, ${d.finding_hash})
    ON CONFLICT(object) DO UPDATE SET
      kind=excluded.kind,
      job=excluded.job,
      content_hash=excluded.content_hash,
      verdict=excluded.verdict,
      severity=excluded.severity,
      confidence=excluded.confidence,
      duplicate_of=excluded.duplicate_of,
      citations=excluded.citations,
      reasoning=excluded.reasoning,
      model=excluded.model,
      cost_micros=excluded.cost_micros,
      effect=excluded.effect,
      confirmed_by=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.confirmed_by ELSE NULL END,
      confirmed_at=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.confirmed_at ELSE NULL END,
      at=CASE WHEN designations.verdict IS excluded.verdict AND designations.severity IS excluded.severity AND designations.effect IS excluded.effect THEN designations.at ELSE excluded.at END,
      proof_related=excluded.proof_related,
      finding_hash=excluded.finding_hash,
      prover_verified_by=NULL,
      prover_verified_at=NULL,
      prover_evidence=NULL`;
}

// ---------------------------------------------------------------- designation reads

export function designationRow(ctx: Ctx, object: string): DesignationRow | undefined {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<DesignationRow>`SELECT * FROM designations WHERE object = ${object}`;
      return rows[0];
    }),
  );
}

export function claimedSeverityOf(repo: RepoContent | null | undefined, object: string): Severity | null {
  return repo?.findings.find((b) => String(b.finding.data.id) === object)?.finding.data.claimed_severity ?? null;
}

function rowNeedsConfirmation(r: DesignationRow, claimedSeverity?: Severity | null): boolean {
  return designationRequiresConfirmation({
    object: r.object,
    verdict: r.verdict,
    severity: r.severity,
    effect: r.effect,
    confidence: r.confidence,
    unverified_execution: hasUnverifiedExecutionCaveat(r.reasoning),
  }, claimedSeverity);
}

function rowToDesignation(
  r: DesignationRow,
  repo: RepoContent | null | undefined,
  currentHash: (id: string) => string | undefined,
): Designation | undefined {
  if (r.kind === "finding" && r.finding_hash) {
    const now = currentHash(r.object);
    if (now !== undefined && now !== r.finding_hash) return undefined;
  }
  const unverifiedExec = hasUnverifiedExecutionCaveat(r.reasoning);
  const needsConfirm = rowNeedsConfirmation(r, claimedSeverityOf(repo, r.object));
  return {
    object: r.object,
    verdict: r.verdict,
    severity: r.severity,
    duplicate_of: r.duplicate_of,
    effect: needsConfirm ? "provisional" : r.effect,
    confirmed: r.confirmed_by !== null,
    at: r.at,
    proof_related: r.proof_related === 1,
    prover_verified: r.prover_verified_by !== null,
    confidence: r.confidence,
    unverified_execution: unverifiedExec,
  };
}

/**
 * For DeriveContext.designation. Pass `{ includePromotedMisalignments: false }` for ledger settlement guardrail amnesty.
 * `repo` (default `ctx.repo`) is the content being derived: a finding designation bound to a finding hash applies only
 * while that finding's record still hashes the same. An author who amends the finding (for example its
 * `claimed_severity`) after the designation cannot change how the earlier judgement applies; the amended content
 * re-queues the automatic review (its content hash changed) and the next designation is bound to the new record.
 * Rows without a finding hash (objects, designations from before the hash was recorded) apply as before.
 */
export function designationLookup(ctx: Ctx, opts: { includePromotedMisalignments?: boolean; repo?: RepoContent | null } = {}): (id: string) => Designation | undefined {
  const designationRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<DesignationRow>`SELECT * FROM designations`;
    }),
  );
  const rows = new Map(designationRows.map((r) => [r.object, r]));
  const promotedMis = opts.includePromotedMisalignments === false ? null : promotedMisalignmentDesignations(ctx);
  const repo = opts.repo === undefined ? ctx.repo : opts.repo;
  const currentHash = findingHashLookup(repo);
  return (id) => {
    const r = rows.get(id);
    if (!r) return promotedMis?.get(id);
    return rowToDesignation(r, repo, currentHash);
  };
}

/** Merged effective checker designations from `designations` plus non-overridden promoted misalignments. */
export function effectiveDesignations(ctx: Ctx): Designation[] {
  const designationRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<DesignationRow>`SELECT * FROM designations ORDER BY object`;
    }),
  );
  const seen = new Set<string>();
  const currentHash = findingHashLookup(ctx.repo);
  const out: Designation[] = [];
  for (const r of designationRows) {
    seen.add(r.object);
    const d = rowToDesignation(r, ctx.repo, currentHash);
    if (d) out.push(d);
  }
  for (const d of promotedMisalignmentDesignations(ctx).values()) {
    if (!seen.has(d.object)) out.push(d);
  }
  return out.sort((a, b) => a.object.localeCompare(b.object));
}

/** Cheap fingerprint of live designations and promoted misalignments for Knowledge Atlas cache invalidation. */
export function designationsFingerprint(ctx: Ctx): string {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [d] = yield* sql<{ n: number; latest: string | null }>`SELECT COUNT(*) AS n, MAX(COALESCE(confirmed_at, prover_verified_at, at)) AS latest FROM designations`;
      const [m] = yield* sql<{ n: number; latest: string | null }>`SELECT COUNT(*) AS n, MAX(COALESCE(promoted_at, decided_at, created_at)) AS latest FROM misalignments WHERE state = 'promoted'`;
      return `${d?.n ?? 0}:${d?.latest ?? ""}|${m?.n ?? 0}:${m?.latest ?? ""}`;
    }),
  );
}

/** Public shape (API, MCP, snapshot, site). */
export function publicDesignation(r: DesignationRow | undefined, claimedSeverity?: Severity | null) {
  if (!r) return null;
  const needsConfirm = rowNeedsConfirmation(r, claimedSeverity);
  const effect = needsConfirm ? "provisional" : r.effect;
  return {
    object: r.object, kind: r.kind, verdict: r.verdict, severity: r.severity, confidence: r.confidence, duplicate_of: r.duplicate_of,
    citations: JSON.parse(r.citations) as unknown[], reasoning: r.reasoning, model: r.model, cost_usd: r.cost_micros / M,
    effect,
    status: r.proof_related === 1 && !r.prover_verified_by ? "advisory" : effect === "provisional" ? (r.confirmed_by ? "confirmed" : "provisional") : "decided",
    confirmed_by: r.confirmed_by, confirmed_at: r.confirmed_at, at: r.at, automatic: true,
    advisory: r.proof_related === 1 && !r.prover_verified_by, proof_related: r.proof_related === 1,
    prover_verification: r.prover_verified_by ? { by: r.prover_verified_by, at: r.prover_verified_at, evidence: r.prover_evidence } : null,
  };
}

export function allDesignations(ctx: Ctx) {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<DesignationRow>`SELECT * FROM designations ORDER BY object`;
    }),
  );
  return rows.map((r) => publicDesignation(r, claimedSeverityOf(ctx.repo, r.object))!);
}

// ---------------------------------------------------------------- enqueue

const recordHashes = new WeakMap<object, string>();

/** Hash of one record. Remembered for records shared between content loads, which are frozen and keep their identity. */
function hashRecord(r: RecordFile<unknown>): string {
  const known = recordHashes.get(r);
  if (known !== undefined) return known;
  const hash = createHash("sha256").update(JSON.stringify([r.path, r.data, r.body])).digest("hex");
  if (isSharedRecord(r)) recordHashes.set(r, hash);
  return hash;
}

/** Hash of a finding's own record (path, front matter, body), without its reviews: the content a designation judged. */
export function findingContentHash(b: FindingBundle): string {
  return hashRecord(b.finding as RecordFile<unknown>);
}

const findingHashCaches = new WeakMap<RepoContent, { bundles: Map<string, FindingBundle>; hashes: Map<string, string> }>();

/** Finding ID -> `findingContentHash` in `repo`, computed on first use per ID and cached per repo object. */
function findingHashLookup(repo: RepoContent | null | undefined): (id: string) => string | undefined {
  if (!repo) return () => undefined;
  let cache = findingHashCaches.get(repo);
  return (id) => {
    if (!cache) {
      cache = { bundles: new Map(repo.findings.map((b) => [String(b.finding.data.id), b])), hashes: new Map() };
      findingHashCaches.set(repo, cache);
    }
    const known = cache.hashes.get(id);
    if (known !== undefined) return known;
    const b = cache.bundles.get(id);
    if (!b) return undefined;
    const h = findingContentHash(b);
    cache.hashes.set(id, h);
    return h;
  };
}

function countedSwarmReviews(ctx: Ctx, b: FindingBundle, dctx: DeriveContext = deriveCtxWithoutDesignations(ctx)): RecordFile<ReviewFrontMatter>[] {
  const round = currentRound(b);
  const classified = classifyReviews(String(b.finding.data.id), b.finding.data.authors ?? [], b.reviews, round, dctx);
  const countedIds = new Set(classified.filter((r) => r.counted).map((r) => r.id));
  return b.reviews
    .filter((r) => countedIds.has(String(r.data.id)))
    .sort((a, z) => String(a.data.id).localeCompare(String(z.data.id)));
}

const reviewedHashes = new WeakMap<object, { reviews: RecordFile<ReviewFrontMatter>[]; hash: string }>();

function hashFindingWithReviews(b: FindingBundle, reviews: RecordFile<ReviewFrontMatter>[]): string {
  if (reviews.length === 0) return hashRecord(b.finding as RecordFile<unknown>);
  const known = reviewedHashes.get(b.finding);
  if (known && known.reviews.length === reviews.length && known.reviews.every((r, i) => r === reviews[i])) return known.hash;
  const hash = createHash("sha256")
    .update(JSON.stringify([b.finding.path, b.finding.data, b.finding.body, reviews.map((r) => [r.path, r.data, r.body])]))
    .digest("hex");
  if (isSharedRecord(b.finding) && reviews.every(isSharedRecord)) reviewedHashes.set(b.finding, { reviews, hash });
  return hash;
}

interface Candidate {
  kind: AutoReviewKind;
  object: string;
  hash: string;
  /** Still open for review (in-review finding, draft node). Decided items are recorded but not reviewed. */
  open: boolean;
}

function candidates(ctx: Ctx, repo: RepoContent): Candidate[] {
  const minSwarm = Number(ctx.policy.quorum.auto_review_min_swarm_reviews ?? 0);
  // One context for the whole pass: it only reads, so the people and lease lookups behind it cannot change midway.
  const base = memoizedReads(deriveCtxWithoutDesignations(ctx));
  const dctx = { ...base, requireFinalAutoReview: minSwarm > 0 };
  const out: Candidate[] = [];
  for (const b of repo.findings) {
    const id = String(b.finding.data.id);
    const st = deriveFinding(b, dctx).state;
    const isOpen = ["in-review", "reopened", "contested", "escalated-review"].includes(st);
    const swarm = countedSwarmReviews(ctx, b, base);
    // Owner decision 2026-12-13: for findings, wait until at least `auto_review_min_swarm_reviews` (2) counted
    // independent swarm reviews have merged before enqueueing Claude to review the cumulative reviews and classify.
    if (minSwarm > 0 && isOpen && swarm.length < minSwarm) continue;
    out.push({ kind: "finding", object: id, hash: hashFindingWithReviews(b, swarm), open: isOpen });
  }
  const reviewsBySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const review of repo.reviews) {
    const subject = review.data.subject;
    const list = reviewsBySubject.get(subject);
    if (list) list.push(review);
    else reviewsBySubject.set(subject, [review]);
  }
  for (const n of repo.nodes as RecordFile<{ id?: string; type?: string }>[]) {
    const id = n.data.id;
    if (typeof id !== "string") continue;
    const st = deriveNodeStatus(n as never, reviewsBySubject.get(id) ?? [], dctx);
    out.push({ kind: "object", object: id, hash: hashRecord(n as RecordFile<unknown>), open: st === "draft" });
  }
  return out;
}

/**
 * Called by importRepo when auto review is configured. New or changed open items are queued; on the first import
 * after enabling, everything is recorded as `backlog` (queued only by an explicit backfill).
 */
export function enqueueFromImport(ctx: Ctx, repo: RepoContent, requestId: string): { queued: number; backlog: number } {
  if (!ctx.autoReview) return { queued: 0, backlog: 0 };
  const first = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM auto_review_jobs`;
      return (rows[0]?.n ?? 0) === 0;
    }),
  );
  const now = iso(ctx.now());
  let queued = 0;
  let backlog = 0;
  for (const c of candidates(ctx, repo)) {
    const exists = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM auto_review_jobs WHERE object = ${c.object} AND content_hash = ${c.hash}`;
        return rows.length > 0;
      }),
    );
    if (exists) continue;
    const state = !c.open ? "skipped" : first ? "backlog" : "queued";
    const id = `ARJ-${randomUUID()}`;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (${id}, ${c.kind}, ${c.object}, ${c.hash}, ${state}, ${now}, ${now})`;
      }),
    );
    if (state === "queued") {
      queued++;
      appendAudit(ctx.db, { at: now, actor: "system:auto-review", op: "auto-review.enqueue", object: c.object, new_state: "queued", request_id: requestId, data: { job: id, kind: c.kind, content_hash: c.hash } });
    } else if (state === "backlog") backlog++;
  }
  return { queued, backlog };
}

/** `shrincs-admin auto-review backfill [--kind finding|object] [--dry-run]`: queue backlog and never-seen open items. */
export function backfill(ctx: Ctx, opts: { kind?: AutoReviewKind; dryRun?: boolean }, actor: string, requestId: string): { would_queue: string[]; queued: number; dry_run: boolean } {
  if (opts.kind && opts.kind !== "finding" && opts.kind !== "object") throw new ApiError("invalid-input", "kind must be finding or object");
  const repo = ctx.repo;
  if (!repo) throw new ApiError("invalid-input", "no content imported yet");
  const list: Candidate[] = [];
  for (const c of candidates(ctx, repo)) {
    if (!c.open || (opts.kind && c.kind !== opts.kind)) continue;
    const j = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ state: string }>`SELECT state FROM auto_review_jobs WHERE object = ${c.object} AND content_hash = ${c.hash}`;
        return rows[0];
      }),
    );
    if (j && j.state !== "backlog") continue;
    if (designationRow(ctx, c.object)?.content_hash === c.hash) continue;
    list.push(c);
  }
  const ids = list.map((c) => c.object);
  if (opts.dryRun) return { would_queue: ids, queued: 0, dry_run: true };
  const now = iso(ctx.now());
  tx(ctx.db, () => {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const c of list) {
          const id = `ARJ-${randomUUID()}`;
          const r = (yield* sql`UPDATE auto_review_jobs SET state = 'queued', updated_at = ${now} WHERE object = ${c.object} AND content_hash = ${c.hash} AND state = 'backlog'`.raw) as SqlWriteResult;
          if (Number(r.changes) === 0) {
            yield* sql`INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, created_at, updated_at) VALUES (${id}, ${c.kind}, ${c.object}, ${c.hash}, 'queued', ${now}, ${now})`;
          }
        }
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "auto-review.backfill", object: opts.kind ?? "all", new_state: "queued", request_id: requestId, data: { count: list.length, objects: ids.slice(0, 200) } });
  });
  return { would_queue: ids, queued: list.length, dry_run: false };
}

// ---------------------------------------------------------------- budget

export function spend(ctx: Ctx, now = ctx.now()): { day_micros: number; month_micros: number } {
  const day = iso(now).slice(0, 10);
  const month = day.slice(0, 7);
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const dayRows = yield* sql<{ s: number | null }>`SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE day = ${day}`;
      const monthRows = yield* sql<{ s: number | null }>`SELECT SUM(CASE WHEN state = 'dispatched' THEN reserved_micros + actual_micros ELSE actual_micros END) AS s FROM auto_review_jobs WHERE month = ${month}`;
      return { day_micros: dayRows[0]?.s ?? 0, month_micros: monthRows[0]?.s ?? 0 };
    }),
  );
}

export type BudgetRefusal = "day-cap" | "month-cap";

export function budgetCheck(ctx: Ctx, perItem: number, now = ctx.now()): BudgetRefusal | null {
  const l = ctx.autoReview?.limits ?? AUTO_REVIEW_LIMITS;
  const s = spend(ctx, now);
  if (s.month_micros + perItem > l.perMonthUsd * M) return "month-cap";
  if (s.day_micros + perItem > l.perDayUsd * M) return "day-cap";
  return null;
}

// ---------------------------------------------------------------- job payload

function citationsFor(repo: RepoContent, data: Record<string, unknown>): CitationRef[] {
  const pins = new Map(repo.pins.map((p) => [p.data.id, p.data]));
  const seen = new Set<string>();
  const out: CitationRef[] = [];
  for (const c of (Array.isArray(data.pins) ? data.pins : []) as { pin?: string; path?: string; lines?: string }[]) {
    const p = c.pin ? pins.get(c.pin) : undefined;
    if (!p || typeof c.path !== "string") continue;
    const pin = String(c.pin);
    const lines = typeof c.lines === "string" ? c.lines : undefined;
    const key = `${pin}\u0000${c.path}\u0000${lines ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pin, repo: p.repo, commit: p.commit, path: c.path, ...(lines !== undefined ? { lines } : {}) });
  }
  return out.slice(0, 20);
}

/** Finding IDs are allocated in order, so a lower number is an earlier finding. */
const findingNumber = (id: string) => Number(/^FND-(\d{6})$/.exec(id)?.[1] ?? NaN);
/**
 * A finding can only be a duplicate of an earlier one. Without this rule two findings could each be marked a
 * duplicate of the other and neither would stand (FND-000331 and FND-000443, 2026-12-12).
 */
export const isEarlierFinding = (target: string, self: string) => findingNumber(target) < findingNumber(self);

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));

function neighbours(repo: RepoContent, self: string, text: string): AutoReviewJob["neighbours"] {
  const mine = tokens(text);
  // Only earlier findings are offered as duplicate candidates (see isEarlierFinding).
  return repo.findings
    .filter((b) => b.finding.data.id !== self && isEarlierFinding(String(b.finding.data.id), self))
    .map((b) => {
      const f = b.finding.data;
      const t = `${String(f.title ?? "").slice(0, 240)}\n${String(f.claim ?? "").slice(0, 800)}`;
      const other = tokens(t);
      let inter = 0;
      for (const w of mine) if (other.has(w)) inter++;
      return { id: String(f.id), t, score: inter / Math.max(1, Math.min(mine.size, other.size)), author: f.authors?.[0] ?? null };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((n) => ({ id: n.id, text: envelope(n.t, n.id, n.author) }));
}

function swarmReviewsForJob(ctx: Ctx, bundle: FindingBundle): AutoReviewSwarmReview[] {
  return countedSwarmReviews(ctx, bundle).map((r) => {
    const d = r.data;
    const author = Array.isArray(d.authors) && typeof d.authors[0] === "number" ? d.authors[0] : null;
    const raw = `---\n${JSON.stringify(d, null, 1)}\n---\n${r.body}`.slice(0, 12_000);
    return {
      id: String(d.id),
      reviewer: author,
      verdict: String(d.verdict ?? ""),
      severity: typeof d.severity_assessment?.level === "string" ? d.severity_assessment.level : null,
      confidence: typeof d.reviewer_confidence === "number" ? d.reviewer_confidence : null,
      reproduction: typeof d.reproduction === "string" ? d.reproduction : null,
      duplicate_of: typeof d.duplicate_of === "string" ? d.duplicate_of : null,
      created: String(d.created ?? ""),
      text: envelope(raw, String(d.id), author),
    };
  });
}

export function buildJob(ctx: Ctx, j: JobRow, budgetMicros: number, now = ctx.now()): AutoReviewJob {
  const repo = ctx.repo;
  if (!repo) throw new Error("no content imported");
  const findingBundle = j.kind === "finding" ? repo.findings.find((b) => b.finding.data.id === j.object) : undefined;
  const rec = (findingBundle ? findingBundle.finding : (repo.nodes as RecordFile<{ id?: string }>[]).find((n) => n.data.id === j.object)) as RecordFile<Record<string, unknown>> | undefined;
  if (!rec) throw new Error(`object ${j.object} not in content`);
  const author = Array.isArray(rec.data.authors) && typeof rec.data.authors[0] === "number" ? rec.data.authors[0] : null;
  const text = `---\n${JSON.stringify(rec.data, null, 1)}\n---\n${rec.body}`.slice(0, 120_000);
  let severityPolicy = "";
  try {
    severityPolicy = readFileSync(join(ctx.repoRoot, "policy", "severity.yaml"), "utf8").slice(0, 20_000);
  } catch {
    severityPolicy = "(policy/severity.yaml unavailable)";
  }
  const reviews = findingBundle ? swarmReviewsForJob(ctx, findingBundle) : undefined;
  const job: AutoReviewJob = {
    job_id: j.id, kind: j.kind, object: j.object, content_hash: j.content_hash,
    record: envelope(text, j.object, author), citations: citationsFor(repo, rec.data),
    neighbours: j.kind === "finding" ? neighbours(repo, j.object, `${String(rec.data.title)}\n${String(rec.data.claim ?? "")}`) : [],
    ...(reviews && reviews.length > 0 ? { reviews } : {}),
    severity_policy: severityPolicy, budget_micros: budgetMicros, model: ctx.autoReview?.model ?? DEFAULT_AUTO_REVIEW_MODEL,
    dispatched_at: iso(now),
  };
  const rawBytes = Buffer.byteLength(JSON.stringify(job), "utf8");
  if (rawBytes > MAX_LAMBDA_EVENT_BYTES) {
    const trimBy = rawBytes - MAX_LAMBDA_EVENT_BYTES + 2048;
    const trimmed = text.slice(0, Math.max(4096, text.length - trimBy));
    job.record = envelope(trimmed, j.object, author);
  }
  return job;
}

// ---------------------------------------------------------------- dispatch (sweep)

const lastBudgetAlert = new WeakMap<Ctx, string>();

type DispatchClaim =
  | { kind: "claimed"; payload: AutoReviewJob; at: string }
  | { kind: "refused"; reason: BudgetRefusal }
  | { kind: "skip" | "full" };

function inFlightCount(ctx: Ctx): number {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM auto_review_jobs WHERE state = 'dispatched'`;
      return rows[0]?.n ?? 0;
    }),
  );
}

// A sweep's snapshot can be stale after any invoke. Recheck capacity and spend under the same
// SQLite write lock as the claim. No asynchronous work is allowed inside that transaction.
function claimReview(ctx: Ctx, j: JobRow, perItem: number, maxInFlight: number): DispatchClaim {
  return tx<DispatchClaim>(ctx.db, () => {
    if (inFlightCount(ctx) >= maxInFlight) return { kind: "full" };
    const stillQueued = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM auto_review_jobs WHERE id = ${j.id} AND state = 'queued' AND updated_at = ${j.updated_at}`;
        return rows.length > 0;
      }),
    );
    if (!stillQueued) return { kind: "skip" };
    const now = ctx.now();
    const at = iso(now);
    const refused = budgetCheck(ctx, perItem, now);
    if (refused) {
      const key = `${at.slice(0, 10)}:${refused}`;
      if (lastBudgetAlert.get(ctx) !== key) {
        const data = spend(ctx, now);
        appendAudit(ctx.db, { at, actor: "system:auto-review", op: "auto-review.budget", object: refused, new_state: "refused", request_id: "auto-review", data });
        lastBudgetAlert.set(ctx, key);
        log(ctx, `ALERT auto-review-budget-exhausted ${JSON.stringify({ refused, ...data })}`);
      }
      return { kind: "refused", reason: refused };
    }
    let payload: AutoReviewJob;
    try {
      payload = buildJob(ctx, j, perItem, now);
    } catch (error) {
      failJob(ctx, j, error instanceof Error ? error.message : String(error), "auto-review-failed");
      return { kind: "skip" };
    }
    const day = at.slice(0, 10);
    const month = at.slice(0, 7);
    // The finding record this dispatch sends (buildJob reads the same `ctx.repo` in this transaction); the result's
    // designation is bound to it, not to whatever the finding says when the result arrives.
    const bundle = j.kind === "finding" ? ctx.repo?.findings.find((b) => b.finding.data.id === j.object) : undefined;
    const findingHash = bundle ? findingContentHash(bundle) : null;
    const claim = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`UPDATE auto_review_jobs SET state = 'dispatched', attempts = attempts + 1, reserved_micros = ${perItem}, day = ${day}, month = ${month}, finding_hash = ${findingHash}, updated_at = ${at} WHERE id = ${j.id} AND state = 'queued'`.raw) as SqlWriteResult;
      }),
    );
    return Number(claim.changes) === 1 ? { kind: "claimed", payload, at } : { kind: "skip" };
  });
}

type InvokeFailure = { kind: "rejected" | "transient" | "uncertain"; message: string };

const decodeInvokeError = Schema.decodeUnknownOption(Schema.Struct({
  name: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
  $metadata: Schema.optional(Schema.Struct({ httpStatusCode: Schema.optional(Schema.Number), attempts: Schema.optional(Schema.Number) })),
}));
const permanentRejection = /^(?:Request(?:Entity)?TooLargeException|InvalidParameter(?:Value)?Exception|InvalidRequestContentException|ValidationException)$/;
const retryableRejection = /^(?:TooManyRequestsException|Throttling(?:Exception)?|ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/;
const ambiguousTransport = /^(?:EPIPE|ETIMEDOUT|ECONNRESET|AbortError|TimeoutError|RequestTimeoutException)$/;

// Event acceptance and receiving the response are separate. Only an explicit rejection or
// pre-connect failure proves it is safe to release spend. Never infer HTTP status from prose.
function invokeFailure(error: unknown): InvokeFailure {
  const unreadable: InvokeFailure = { kind: "uncertain", message: "unreadable invoke failure" };
  let message: string;
  let info: Option.Option.Value<ReturnType<typeof decodeInvokeError>> | undefined;
  let code: string;
  try {
    const isError = error instanceof Error;
    const detail = isError ? error.message : typeof error === "string" ? error : unreadable.message;
    if (typeof detail !== "string") return unreadable;
    message = detail.slice(0, 300);
    info = Option.getOrUndefined(decodeInvokeError(error));
    code = info?.code || info?.name || (isError ? error.name : "");
    if (typeof code !== "string") return unreadable;
  } catch {
    // A throwing accessor or decoder must not turn the tryPromise catcher into a defect.
    return unreadable;
  }
  const status = info?.$metadata?.httpStatusCode;
  const attempts = info?.$metadata?.attempts;
  // A final rejection cannot rule out acceptance on an earlier SDK attempt.
  if ((attempts !== undefined && attempts !== 1) || ambiguousTransport.test(code) || ambiguousTransport.test(info?.name ?? "") ||
      (status !== undefined && (status >= 500 || status === 408))) return { kind: "uncertain", message };
  if (attempts === 1 && ((code === "AccessDeniedException" && status === 403) ||
      (code === "ResourceNotFoundException" && status === 404))) return { kind: "transient", message: code };
  if (status === 403 || status === 404 || code === "AccessDeniedException" || code === "ResourceNotFoundException") return { kind: "uncertain", message };
  if (status === 429 || retryableRejection.test(code)) return { kind: "transient", message };
  if (status === 400 || status === 413 || permanentRejection.test(code)) return { kind: "rejected", message };
  // Legacy adapters report just the exception prefix or a literal busy rejection.
  if (status === undefined && (!code || code === "Error")) {
    if (message === "service busy") return { kind: "transient", message };
    if (permanentRejection.test(message.split(":", 1)[0]!)) return { kind: "rejected", message };
  }
  return { kind: "uncertain", message };
}

/** One sequential dispatch pass. Only the next scheduled pass retries a known transient rejection. */
export const dispatchReviews = Effect.fn("AutoReview.dispatch")(function* (ctx: Ctx, shutdown?: AbortSignal) {
  const rt = ctx.autoReview;
  const out = { dispatched: [] as string[], refused: null as BudgetRefusal | null, timed_out: [] as string[] };
  if (!rt) return out;
  const now = ctx.now();
  const perItem = Math.round((rt.limits ?? AUTO_REVIEW_LIMITS).perItemUsd * M);
  const maxInFlight = Math.max(1, rt.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT);
  const jobs = yield* Effect.try(() => {
    const requeued = new Set<string>();
    const cutoff = iso(new Date(now.getTime() - DISPATCH_TIMEOUT_MS));
    const timedOut = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<JobRow>`SELECT * FROM auto_review_jobs WHERE state = 'dispatched' AND updated_at < ${cutoff}`;
      }),
    );
    for (const j of timedOut) {
      if ((j.attempts ?? 1) <= 1) {
        if (retryTimedOutJob(ctx, j)) {
          out.timed_out.push(j.id);
          requeued.add(j.id);
        }
      } else if (failJob(ctx, j, "no result before the dispatch timeout", "auto-review-timeout")) {
        out.timed_out.push(j.id);
      }
    }
    const limit = Math.min(DISPATCH_PER_SWEEP, Math.max(0, maxInFlight - inFlightCount(ctx)));
    if (limit <= 0) return [] as JobRow[];
    const fetchLimit = limit + requeued.size;
    const queued = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<JobRow>`SELECT * FROM auto_review_jobs WHERE state = 'queued' ORDER BY created_at, id LIMIT ${fetchLimit}`;
      }),
    );
    return queued
      .filter((j) => !requeued.has(j.id))
      .slice(0, limit);
  });
  for (const j of jobs) {
    // Account for the current invoke, but leave the next reservation for restart.
    if (shutdown?.aborted || ctx.shutdownSignal?.aborted) break;
    const claim = yield* Effect.try(() => claimReview(ctx, j, perItem, maxInFlight));
    if (claim.kind === "full") break;
    if (claim.kind === "refused") {
      out.refused = claim.reason;
      break;
    }
    if (claim.kind !== "claimed") continue;
    const { at, payload } = claim;
    const invocation = yield* Effect.tryPromise({
      try: (signal) => rt.invoke(rt.functionName, payload, signal),
      catch: invokeFailure,
    }).pipe(
      Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail<InvokeFailure>({ kind: "uncertain", message: "invoke timed out" }) }),
      Effect.result,
    );
    if (Result.isSuccess(invocation)) {
      // Audit failure is not a transport rejection. The reviewer may already be running.
      yield* Effect.try(() => appendAudit(ctx.db, { at, actor: "system:auto-review", op: "auto-review.dispatch", object: j.object, prior_state: "queued", new_state: "dispatched", request_id: "auto-review", data: { job: j.id, reserved_micros: perItem, model: payload.model } }));
      out.dispatched.push(j.id);
      continue;
    }
    const { kind, message } = invocation.failure;
    // A timeout or interruption cannot prove non-delivery. Leave the reservation for a late
    // result or the normal 20-minute expiry. Never overwrite a result received during invoke.
    if (kind !== "uncertain") {
      yield* Effect.try(() => tx(ctx.db, () => {
        const released = runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return (yield* sql`UPDATE auto_review_jobs SET state = 'queued', attempts = CASE WHEN ${kind} = 'transient' AND attempts > 0 THEN attempts - 1 ELSE attempts END, reserved_micros = 0, day = ${j.day}, month = ${j.month}, error = ${message}, updated_at = ${at}
              WHERE id = ${j.id} AND state = 'dispatched' AND updated_at = ${at}`.raw) as SqlWriteResult;
          }),
        );
        if (Number(released.changes) && kind === "rejected") failJob(ctx, { ...j, updated_at: at }, `invoke rejected: ${message}`, "auto-review-failed", 0);
      }));
      if (kind === "rejected") continue;
    }
    log(ctx, `ALERT auto-review-failed ${JSON.stringify({ job: j.id, object: j.object, stage: "invoke", kind })}`);
    break;
  }
  return out;
});

/** Promise boundary: operational failures reject; handled invoke outcomes follow the sweep policy. */
export function dispatch(ctx: Ctx, shutdown?: AbortSignal) {
  return Effect.runPromise(dispatchReviews(ctx, shutdown));
}

function retryTimedOutJob(ctx: Ctx, j: JobRow): boolean {
  const now = iso(ctx.now());
  const booked = j.state === "dispatched" ? j.reserved_micros : 0;
  const attempts = Math.max(1, j.attempts ?? 1);
  const retried = tx(ctx.db, () => {
    const updated = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`UPDATE auto_review_jobs SET state = 'queued', attempts = ${attempts}, reserved_micros = 0, actual_micros = actual_micros + ${booked}, error = ${"no result before the dispatch timeout"}, updated_at = ${now}
          WHERE id = ${j.id} AND state = 'dispatched' AND updated_at = ${j.updated_at}`.raw) as SqlWriteResult;
      }),
    );
    if (!Number(updated.changes)) return false;
    appendAudit(ctx.db, {
      at: now, actor: "system:auto-review", op: "auto-review.retry", object: j.object, prior_state: "dispatched", new_state: "queued",
      reason: "dispatch-timeout", request_id: "auto-review", data: { job: j.id, attempt: attempts, booked_micros: booked },
    });
    return true;
  });
  if (!retried) return false;
  log(ctx, `ALERT auto-review-timeout-retry ${JSON.stringify({ job: j.id, object: j.object, attempt: attempts })}`);
  return true;
}

function failJob(ctx: Ctx, j: JobRow, error: string, marker: string, actualMicros?: number): boolean {
  const now = iso(ctx.now());
  // actual_micros carries spend from earlier attempts of a retried job (0 on a first attempt); this attempt adds to it.
  // Without a reported cost (timeout), a dispatched job books its whole reservation.
  const booked = actualMicros ?? (j.state === "dispatched" ? j.reserved_micros : 0);
  const errText = error.slice(0, 500);
  const failed = tx(ctx.db, () => {
    const updated = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`UPDATE auto_review_jobs SET state = 'auto-review-failed', error = ${errText}, actual_micros = actual_micros + ${booked}, updated_at = ${now}
          WHERE id = ${j.id} AND state = ${j.state} AND updated_at = ${j.updated_at}`.raw) as SqlWriteResult;
      }),
    );
    if (!Number(updated.changes)) return false;
    appendAudit(ctx.db, { at: now, actor: "system:auto-review", op: "auto-review.fail", object: j.object, prior_state: j.state, new_state: "auto-review-failed", reason: error.slice(0, 300), request_id: "auto-review", data: { job: j.id } });
    return true;
  });
  if (!failed) return false;
  log(ctx, `ALERT ${marker} ${JSON.stringify({ job: j.id, object: j.object, error: error.slice(0, 300) })}`);
  return true;
}

// ---------------------------------------------------------------- result (HMAC /internal/events)

/** Tests only: the ledger re-settle every designation change runs. */
export const resettleForTest = (ctx: Ctx, requestId: string): number => resettle(ctx, requestId);

/** Recompute outcomes, ledger and tiers after a designation changed (points and tiers re-check every time). */
export function resettle(ctx: Ctx, requestId: string): number {
  if (!ctx.repo) return 0;
  const n = settleLedger(ctx, ctx.repo, requestId);
  tx(ctx.db, () => refreshAllTiers(ctx, requestId));
  return n;
}

export function applyResult(ctx: Ctx, ev: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const jobId = typeof ev.job_id === "string" ? ev.job_id : "";
  const j = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<JobRow>`SELECT * FROM auto_review_jobs WHERE id = ${jobId}`;
      return rows[0];
    }),
  );
  if (!j) throw new ApiError("invalid-input", "not-found: job", undefined, 404);
  if (j.state !== "dispatched") return { job: j.id, ignored: true, state: j.state };
  const cost = typeof ev.cost_micros === "number" && Number.isFinite(ev.cost_micros) && ev.cost_micros >= 0 ? Math.ceil(ev.cost_micros) : j.reserved_micros;
  if (ev.ok !== true) {
    failJob(ctx, j, typeof ev.error === "string" ? ev.error : "auto reviewer reported failure", "auto-review-failed", cost);
    ctx.autoReview?.onResult?.();
    return { job: j.id, state: "auto-review-failed" };
  }
  // Re-validate here: the API does not trust the Lambda's parse any more than the model's output.
  const cits = Array.isArray(ev.input_citations) ? (ev.input_citations as CitationRef[]) : [];
  // Only this signed callback supplies a panel size. Older results and single-model jobs carry no split votes.
  const panelSize = typeof ev.model === "string" ? ev.model.split("+").filter(Boolean).length : 0;
  const parsed = parseAutoReviewOutput(JSON.stringify(ev.result ?? null), j.kind, cits, panelSize);
  if (!parsed.ok) {
    failJob(ctx, j, `result failed validation: ${parsed.error}`, "auto-review-failed", cost);
    ctx.autoReview?.onResult?.();
    return { job: j.id, state: "auto-review-failed" };
  }
  const v = parsed.value;
  const repo = ctx.repo;
  if (v.duplicate_of && repo && !repo.findings.some((b) => b.finding.data.id === v.duplicate_of && b.finding.data.id !== j.object)) {
    failJob(ctx, j, `duplicate_of ${v.duplicate_of} is not an existing finding`, "auto-review-failed", cost);
    ctx.autoReview?.onResult?.();
    return { job: j.id, state: "auto-review-failed" };
  }
  if (v.duplicate_of && j.kind === "finding" && !isEarlierFinding(v.duplicate_of, j.object)) {
    failJob(ctx, j, `duplicate_of ${v.duplicate_of} is not earlier than ${j.object}`, "auto-review-failed", cost);
    ctx.autoReview?.onResult?.();
    return { job: j.id, state: "auto-review-failed" };
  }
  const now = iso(ctx.now());
  const model = typeof ev.model === "string" ? ev.model.slice(0, 200) : (ctx.autoReview?.model ?? DEFAULT_AUTO_REVIEW_MODEL);
  const claimedSeverity = j.kind === "finding"
    ? (repo?.findings.find((b) => b.finding.data.id === j.object)?.finding.data.claimed_severity ?? null)
    : null;
  const effect = designationEffect(j.kind, v.severity, v.verdict, {
    object: j.object,
    claimedSeverity,
    confidence: v.confidence,
    reasoning: v.reasoning,
  });
  const proofRelated = (j.kind === "finding" && proofRelatedRecord(ctx, j.object)) || v.proof_related;
  // Bind the designation to the finding record the reviewer was sent (recorded at dispatch). A job dispatched before
  // that column existed falls back to the current record.
  const currentBundle = j.kind === "finding" ? repo?.findings.find((b) => b.finding.data.id === j.object) : undefined;
  const findingHash = j.kind === "finding" ? (j.finding_hash ?? (currentBundle ? findingContentHash(currentBundle) : null)) : null;
  const prior = designationRow(ctx, j.object);
  const applied = tx(ctx.db, () => {
    const written = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const updated = (yield* sql`UPDATE auto_review_jobs SET state = 'done', actual_micros = actual_micros + ${cost}, updated_at = ${now}
          WHERE id = ${j.id} AND state = 'dispatched' AND updated_at = ${j.updated_at}`.raw) as SqlWriteResult;
        if (!Number(updated.changes)) return false;
        yield* upsertDesignation(sql, {
          object: j.object,
          kind: j.kind,
          job: j.id,
          content_hash: j.content_hash,
          verdict: v.verdict,
          severity: v.severity,
          confidence: v.confidence,
          duplicate_of: v.duplicate_of,
          citations: JSON.stringify(v.citations),
          reasoning: v.reasoning,
          model,
          cost_micros: cost,
          effect,
          at: now,
          proof_related: proofRelated ? 1 : 0,
          finding_hash: findingHash,
        });
        return true;
      }),
    );
    if (!written) return false;
    appendAudit(ctx.db, {
      at: now, actor: "system:auto-review", op: "auto-review.designate", object: j.object, prior_state: prior ? prior.verdict : null, new_state: v.verdict, request_id: requestId,
      data: { job: j.id, kind: j.kind, content_hash: j.content_hash, verdict: v.verdict, severity: v.severity, confidence: v.confidence, duplicate_of: v.duplicate_of, citations: v.citations, reasoning: v.reasoning, model, cost_micros: cost, effect, at: now, proof_related: proofRelated, finding_hash: findingHash },
    });
    return true;
  });
  if (!applied) {
    const state = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ state: string }>`SELECT state FROM auto_review_jobs WHERE id = ${j.id}`;
        return rows[0]?.state;
      }),
    );
    return { job: j.id, ignored: true, state };
  }
  let posted = 0;
  if (ctx.autoReview?.scheduleResettle) ctx.autoReview.scheduleResettle(requestId);
  else posted = resettle(ctx, requestId);
  ctx.autoReview?.onResult?.();
  return { job: j.id, state: "done", object: j.object, verdict: v.verdict, effect, advisory: proofRelated, ledger_posted: posted };
}

/** `shrincs-admin auto-review confirm <object>`: a maintainer confirms a provisional (high/critical) designation. */
export function confirmDesignation(ctx: Ctx, object: string, actor: string, reason: string, requestId: string): Record<string, unknown> {
  const d = designationRow(ctx, object);
  if (!d) throw new ApiError("invalid-input", `not-found: designation ${object}`, undefined, 404);
  if (!rowNeedsConfirmation(d, claimedSeverityOf(ctx.repo, object))) throw new ApiError("invalid-input", `${object}: designation is not provisional`);
  if (d.confirmed_by) return { object, confirmed: true, already: true };
  if (!reason.trim()) throw new ApiError("invalid-input", "reason is required");
  const now = iso(ctx.now());
  tx(ctx.db, () => {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE designations SET confirmed_by = ${actor}, confirmed_at = ${now} WHERE object = ${object}`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "auto-review.confirm", object, prior_state: "provisional", new_state: "confirmed", reason: reason.slice(0, 500), request_id: requestId, data: { confirmed_by: actor, confirmed_at: now } });
  });
  return { object, confirmed: true, ledger_posted: resettle(ctx, requestId) };
}

/** Prover rule detection from the current content (targets, links, pins); see checker isProofRelated. */
function proofRelatedRecord(ctx: Ctx, object: string): boolean {
  const f = ctx.repo?.findings.find((b) => b.finding.data.id === object)?.finding;
  return f ? isProofRelated(f.data as unknown as Record<string, unknown>) : false;
}

/**
 * `shrincs-admin auto-review prover-verified <FND> --evidence "…"`: record that a completed proof development compiles
 * and the verifier agrees it is valid. Only then does a proof-related (advisory) designation take effect; high and
 * critical still need `confirm`. The evidence (CI run, commit, verifier) is public in the audit log.
 */
export function proverVerified(ctx: Ctx, object: string, actor: string, evidence: string, requestId: string): Record<string, unknown> {
  const d = designationRow(ctx, object);
  if (!d) throw new ApiError("invalid-input", `not-found: designation ${object}`, undefined, 404);
  if (d.proof_related !== 1) throw new ApiError("invalid-input", `${object}: designation is not proof-related`);
  if (!evidence.trim()) throw new ApiError("invalid-input", "evidence is required (the proof development, its compiling CI run and the verifier's verdict)");
  if (d.prover_verified_by) return { object, prover_verified: true, already: true };
  const now = iso(ctx.now());
  const ev = evidence.trim().slice(0, 2000);
  tx(ctx.db, () => {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE designations SET prover_verified_by = ${actor}, prover_verified_at = ${now}, prover_evidence = ${ev} WHERE object = ${object}`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "auto-review.prover-verified", object, prior_state: "advisory", new_state: "prover-verified", reason: ev.slice(0, 500), request_id: requestId, data: { by: actor, at: now, evidence: ev } });
  });
  return { object, prover_verified: true, ledger_posted: resettle(ctx, requestId) };
}

/** `shrincs-admin auto-review clear <object>`: withdraw a designation (its effect and ledger entries reverse). */
export function clearDesignation(ctx: Ctx, object: string, actor: string, reason: string, requestId: string): Record<string, unknown> {
  const d = designationRow(ctx, object);
  if (!d) throw new ApiError("invalid-input", `not-found: designation ${object}`, undefined, 404);
  if (!reason.trim()) throw new ApiError("invalid-input", "reason is required");
  const now = iso(ctx.now());
  tx(ctx.db, () => {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM designations WHERE object = ${object}`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "auto-review.clear", object, prior_state: d.verdict, new_state: "cleared", reason: reason.slice(0, 500), request_id: requestId });
  });
  return { object, cleared: true, ledger_posted: resettle(ctx, requestId) };
}

/**
 * A failure recorded before the Lambda told rejections apart (session 23): Bedrock refused the request before any
 * inference (a ValidationException, e.g. "`temperature` is deprecated for this model"), yet the worst case was booked.
 * Newer rows say MODEL_CALL_REJECTED in the Lambda and already book only real usage, so they are never reset.
 */
const LEGACY_REJECTED = /^model call failed: (?:ValidationException: |AccessDeniedException: |ResourceNotFoundException: )?The model returned the following errors|^model call failed: (?:ValidationException|AccessDeniedException|ResourceNotFoundException)\b/;
export const failedWithoutUsage = (error: string | null): boolean => !!error && LEGACY_REJECTED.test(error);

/**
 * `shrincs-admin auto-review retry [--object <ID>] [--dry-run]`: requeue `auto-review-failed` jobs. Spend wrongly
 * booked for a call the provider rejected before inference is reset to zero; any other recorded spend stays on the
 * row and the retry's cost is added to it. One audit row per requeued job.
 */
export function retryFailed(ctx: Ctx, opts: { object?: string; dryRun?: boolean }, actor: string, requestId: string): { retried: { job: string; object: string; reset_micros: number; kept_micros: number }[]; dry_run: boolean } {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return opts.object
        ? yield* sql<JobRow>`SELECT * FROM auto_review_jobs WHERE state = 'auto-review-failed' AND object = ${opts.object} ORDER BY created_at, id`
        : yield* sql<JobRow>`SELECT * FROM auto_review_jobs WHERE state = 'auto-review-failed' ORDER BY created_at, id`;
    }),
  );
  if (opts.object && rows.length === 0) throw new ApiError("invalid-input", `not-found: no auto-review-failed job for ${opts.object}`, undefined, 404);
  const retried = rows.map((j) => {
    const reset = failedWithoutUsage(j.error) ? j.actual_micros : 0;
    return { job: j.id, object: j.object, reset_micros: reset, kept_micros: j.actual_micros - reset };
  });
  if (opts.dryRun) return { retried, dry_run: true };
  const now = iso(ctx.now());
  tx(ctx.db, () => {
    for (const [i, r] of retried.entries()) {
      const j = rows[i]!;
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE auto_review_jobs SET state = 'queued', reserved_micros = 0, actual_micros = ${r.kept_micros}, error = NULL, updated_at = ${now} WHERE id = ${j.id} AND state = 'auto-review-failed'`;
        }),
      );
      appendAudit(ctx.db, {
        at: now, actor, op: "auto-review.retry", object: j.object, prior_state: "auto-review-failed", new_state: "queued", reason: (j.error ?? "").slice(0, 300), request_id: requestId,
        data: { job: j.id, prior_actual_micros: j.actual_micros, reset_micros: r.reset_micros, kept_micros: r.kept_micros },
      });
    }
  });
  return { retried, dry_run: false };
}

/**
 * Status. `env` is the process environment of the caller: the shrincs-admin CLI builds a context without the
 * dispatcher runtime, so it reports the configuration the API service would start with (same api.env).
 */
export function autoReviewStatus(ctx: Ctx, env?: Record<string, string | undefined>): Record<string, unknown> {
  const cfg = ctx.autoReview ? { functionName: ctx.autoReview.functionName, model: ctx.autoReview.model } : env ? autoReviewEnabled(env) : null;
  const { states, unconfirmed, advisory } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const states = yield* sql<{ state: string; n: number }>`SELECT state, COUNT(*) AS n FROM auto_review_jobs GROUP BY state ORDER BY state`;
      const unconfirmed = yield* sql<DesignationRow>`SELECT * FROM designations WHERE confirmed_by IS NULL ORDER BY object`;
      const advisory = yield* sql<{ object: string }>`SELECT object FROM designations WHERE proof_related = 1 AND prover_verified_by IS NULL ORDER BY object`;
      return { states, unconfirmed, advisory };
    }),
  );
  const provisional = unconfirmed.filter((r) => rowNeedsConfirmation(r, claimedSeverityOf(ctx.repo, r.object)));
  const s = spend(ctx);
  const l = ctx.autoReview?.limits ?? AUTO_REVIEW_LIMITS;
  return {
    enabled: !!cfg, model: cfg?.model ?? null, function_name: cfg?.functionName ?? null, jobs: Object.fromEntries(states.map((r) => [r.state, r.n])),
    spend_usd: { day: s.day_micros / M, month: s.month_micros / M }, limits_usd: l,
    provisional: provisional.map((r) => r.object),
    advisory: advisory.map((r) => r.object),
  };
}

// ---------------------------------------------------------------- rebuild replay (snapshot.ts)

/** Replay one audit row into the designations / jobs tables. Returns true when it was an auto-review row. */
export function replayAutoReview(ctx: Ctx, e: { op: string; object: string; actor: string; data: unknown; at: string }): boolean {
  const d = (e.data ?? {}) as Record<string, unknown>;
  switch (e.op) {
    case "auto-review.designate": {
      const job = String(d.job);
      const kind = String(d.kind);
      const contentHash = String(d.content_hash);
      const costMicros = Number(d.cost_micros ?? 0);
      const day = e.at.slice(0, 10);
      const month = e.at.slice(0, 7);
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* upsertDesignation(sql, {
            object: e.object,
            kind,
            job,
            content_hash: contentHash,
            verdict: String(d.verdict),
            severity: (d.severity as string | null) ?? null,
            confidence: Number(d.confidence),
            duplicate_of: (d.duplicate_of as string | null) ?? null,
            citations: JSON.stringify(d.citations ?? []),
            reasoning: String(d.reasoning ?? ""),
            model: String(d.model ?? ""),
            cost_micros: costMicros,
            effect: String(d.effect),
            at: String(d.at ?? e.at),
            proof_related: d.proof_related === true ? 1 : 0,
            finding_hash: typeof d.finding_hash === "string" ? d.finding_hash : null,
          });
          yield* sql`INSERT INTO auto_review_jobs (id, kind, object, content_hash, state, actual_micros, day, month, created_at, updated_at)
            VALUES (${job}, ${kind}, ${e.object}, ${contentHash}, 'done', ${costMicros}, ${day}, ${month}, ${e.at}, ${e.at})
            ON CONFLICT(id) DO UPDATE SET state = 'done', actual_micros = excluded.actual_micros`;
        }),
      );
      return true;
    }
    case "auto-review.confirm": {
      const confirmedBy = String(d.confirmed_by ?? e.actor);
      const confirmedAt = String(d.confirmed_at ?? e.at);
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE designations SET confirmed_by = ${confirmedBy}, confirmed_at = ${confirmedAt} WHERE object = ${e.object}`;
        }),
      );
      return true;
    }
    case "auto-review.prover-verified": {
      const verifiedBy = String(d.by ?? e.actor);
      const verifiedAt = String(d.at ?? e.at);
      const evidence = String(d.evidence ?? "");
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE designations SET prover_verified_by = ${verifiedBy}, prover_verified_at = ${verifiedAt}, prover_evidence = ${evidence} WHERE object = ${e.object}`;
        }),
      );
      return true;
    }
    case "auto-review.clear":
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM designations WHERE object = ${e.object}`;
        }),
      );
      return true;
    case "auto-review.enqueue":
    case "auto-review.dispatch":
    case "auto-review.fail":
    case "auto-review.backfill":
    case "auto-review.budget":
    case "auto-review.retry":
      return true; // queue state is operational; a rebuilt API re-queues from the next import
    default:
      return false;
  }
}

// ---------------------------------------------------------------- host wiring (server.ts)

/** Asynchronous invoke (InvocationType Event) over the egress proxy, as ADR 0034's proxied client. */
export async function asyncLambdaInvoker(env: Record<string, string | undefined> = process.env): Promise<AutoReviewRuntime["invoke"]> {
  const { LambdaClient, InvokeCommand } = await import("@aws-sdk/client-lambda");
  const { awsRequestHandler } = await import("./issuefiler.ts");
  const client = new LambdaClient({ requestHandler: await awsRequestHandler(env), maxAttempts: 1 });
  return async (functionName, payload, signal) => {
    const r = await client.send(new InvokeCommand({ FunctionName: functionName, InvocationType: "Event", Payload: Buffer.from(JSON.stringify(payload)) }), { abortSignal: signal });
    if (r.StatusCode !== 202) throw Object.assign(new Error(`${functionName}: async invoke status ${r.StatusCode}`), { $metadata: r.$metadata });
  };
}
