// Leasing lifecycle (01 §3.2, §4.5, §5.4–5.7, §5.10, §6.2): eligibility, dispatch, heartbeat, extend, notes,
// release, expiry sweep, submissions and ID reservation. Every mutation runs in BEGIN IMMEDIATE with its audit entry.
import { GUARDRAIL_REASON, guardrailHeldTaskIds, heldFromAgent, isGuardrailHeld, settleGuardrailRelease } from "./guardrail.ts";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { FOLLOW_UP_SUBJECT_PREFIX, MAX_SUBAGENTS, buildKnowledgeAtlas, buildLeaseKnowledgeContext, currentRound, deriveFollowUps, envelope, followUpPolicy, newBoundary, researchMethod, similar, tokens, type AgentDeclaration, type DerivedLead, type Envelope, type KnowledgeAtlas, type RepoContent, type SubagentDeclaration } from "@shrincs/checker";

const followUpByIdCache = new WeakMap<RepoContent, Map<string, DerivedLead>>();
function derivedFollowUpById(repo: RepoContent): Map<string, DerivedLead> {
  let m = followUpByIdCache.get(repo);
  if (!m) {
    m = new Map(deriveFollowUps(repo).map((d) => [d.id, d]));
    followUpByIdCache.set(repo, m);
  }
  return m;
}

const leaseAtlasCache = new WeakMap<object, { repo: RepoContent; fingerprint: string; atlas: KnowledgeAtlas; builtAt: string }>();
function leaseAtlas(ctx: Ctx) {
  if (!ctx.repo) return null;
  const fingerprint = designationsFingerprint(ctx);
  const cached = leaseAtlasCache.get(ctx.db as object);
  if (cached && cached.repo === ctx.repo && cached.fingerprint === fingerprint) return cached;
  const atlas = buildKnowledgeAtlas(ctx.repo, { policy: ctx.policy, ctx: memoizedReads(deriveCtx(ctx)) });
  const snapshot = { repo: ctx.repo, fingerprint, atlas, builtAt: ctx.now().toISOString() };
  leaseAtlasCache.set(ctx.db as object, snapshot);
  return snapshot;
}
import { Effect, Schema, Struct } from "effect";
import { SqlClient, SqlError } from "effect/sql";
import { appendAudit } from "./audit.ts";
import { designationsFingerprint } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { clusters, isPaused, mode, pausedScopes } from "./controls.ts";
import { tx } from "./db.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { TitleIndex } from "./dedup.ts";
import { isMisalignmentTask, recordMisalignmentGuardrailRelease } from "./graveyard-mission.ts";
import { suggestAlternatives } from "./issue-map.ts";
import { isSourcing, replenish, sourcingProgress, sourcingRefusal } from "./replenish.ts";
import { lintText } from "./lint.ts";
import {
  effectiveTier, isBadge, isConflicted, limits, newAccountAllowance, personRow, probation, requirePerson, syncException, throughput, type Capability, type PersonRow,
} from "./people.ts";
import { LIVE_LEASE_SQL, UNBOUNDED, UNSOLICITED, allSlotCounts, answerOf, answerRecordAuthors, answerRecordLease, answeredDuplicateIndex, answeredOrPendingTaskIds, deriveCtx, hasPendingAnswer, liveState, memoizedReads, nextId, questionPickEmbargo, recordReviewHistory, settleAnswered, taskDisplayTitle, taskDuplicateTexts, taskRow, singleAnswerKinds, withheld, withheldSets, type SlotCounts, type TaskRow, type Withheld } from "./tasks.ts";
import { ApiError, DAY, HOUR, MIN, SEV_RANK, TIER_RANK, addMs, canonical, iso, isStringArray, parseJson, randomToken, sha256 } from "./util.ts";
import { isSchnitzel } from "./throughput.ts";
import { BACKLOG_REFUSAL, WINDOW_OBJECT, WINDOW_PROMOTE, isBacklogged, refillWindow, taskWindow } from "./window.ts";

/** Stored lease, before projecting the agent JSON and related records for the public API. */
export const LeaseRow = Schema.Struct({
  id: Schema.String, task: Schema.String, slot: Schema.Int, holder: Schema.Int, kind: Schema.String,
  agent: Schema.String, issued_at: Schema.String, last_heartbeat_at: Schema.String,
  expires_at: Schema.String, hard_deadline: Schema.String, extensions_used: Schema.Int,
  // The writer converts an unbounded decimal points_basis to Number; SQLite can store it as REAL.
  points_locked: Schema.NullOr(Schema.Number),
  state: Schema.Literals(["active", "released", "expired", "fulfilled", "revoked"]),
  release_reason: Schema.NullOr(Schema.String), ended_at: Schema.NullOr(Schema.String),
  hb_seq: Schema.Number, ext_seq: Schema.Finite, last_checkpoint_at: Schema.String,
  reassigned_at: Schema.NullOr(Schema.String), public_reason: Schema.NullOr(Schema.String),
  exclusive: Schema.optionalKey(Schema.Int), picked: Schema.optionalKey(Schema.Int),
});
export interface LeaseRow extends Schema.Schema.Type<typeof LeaseRow> {}

/** Synchronous transaction callers need the entire stored lease. */
export const LEASE_BY_ID_SQL = "SELECT * FROM leases WHERE id = ?";
export const leaseRow = (ctx: Ctx, id: string): LeaseRow | undefined =>
  runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<LeaseRow>`SELECT * FROM leases WHERE id = ${id}`;
      return rows[0];
    }),
  );

const actorOf = (id: number): string => `u${id}`;
const isReviewKind = (ctx: Ctx, kind: string): boolean => ctx.policy.leases.review_kinds.includes(kind);
/**
 * A lease kind whose deliverable is a review file needs one REV- ID: the review kinds, plus any kind whose allowed
 * paths (policy/paths.yaml) name a reviews/REV-*.md file, such as reproduce (issue 1264). Only the review kinds are
 * assign-only and count toward review debt; this decides the ID alone.
 */
export const needsReviewId = (policy: Ctx["policy"], kind: string): boolean =>
  policy.leases.review_kinds.includes(kind) || (policy.paths.kinds[kind] ?? []).some((p) => /(^|\/)reviews\/REV-/.test(p));
const isFindingKind = (ctx: Ctx, kind: string): boolean => ctx.policy.leases.finding_producing_kinds.includes(kind);

// ---- agent declaration -----------------------------------------------------------------------

const AGENT_FIELDS = "agent needs tool, model, autonomy, operator_reviewed, protocol_version";

export type ExtendedAgentDeclaration = AgentDeclaration & {
  guardrail_encountered?: boolean;
  guardrail_note?: string;
};

function parseGuardrailFlag(v: unknown, bad: (field: string, want: string) => ApiError): boolean | undefined {
  if (v === undefined) return undefined;
  const b = v === "yes" ? true : v === "no" ? false : v;
  if (typeof b !== "boolean") throw bad("guardrail_encountered", 'true | false (or "yes" | "no")');
  return b;
}

function parseGuardrailNote(
  v: unknown,
  encountered: boolean | undefined,
  bad: (field: string, want: string) => ApiError,
): string | undefined {
  if (v === undefined || v === null || (v === "" && encountered !== true)) {
    if (encountered === true) throw bad("guardrail_note", "required string of 1-500 characters when guardrail_encountered is true");
    return undefined;
  }
  if (typeof v !== "string") throw bad("guardrail_note", "a string of 1-500 characters");
  const trimmed = v.trim();
  if (!trimmed || [...trimmed].length > 500) {
    throw bad("guardrail_note", encountered === true
      ? "required string of 1-500 characters when guardrail_encountered is true"
      : "a string of 1-500 characters");
  }
  return trimmed;
}

export function parseAgent(v: unknown): ExtendedAgentDeclaration {
  const a = v as Partial<ExtendedAgentDeclaration> | undefined;
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new ApiError("invalid-input", `agent declaration required: ${AGENT_FIELDS}`);
  const bad = (field: string, want: string): ApiError => new ApiError("invalid-input", `agent.${field}: ${want}; ${AGENT_FIELDS}`);
  if (typeof a.tool !== "string" || !a.tool || a.tool.length > 100) throw bad("tool", "a string of 1-100 characters");
  if (typeof a.model !== "string" || !a.model || a.model.length > 100) throw bad("model", "a string of 1-100 characters");
  if (!["autopilot", "supervised", "manual"].includes(a.autonomy as string)) throw bad("autonomy", "autopilot | supervised | manual");
  // protocol.txt 6.5 writes the declaration as "yes | no"; both spellings are accepted and stored as a boolean.
  const reviewed = (a.operator_reviewed as unknown) === "yes" ? true : (a.operator_reviewed as unknown) === "no" ? false : a.operator_reviewed;
  if (typeof reviewed !== "boolean") throw bad("operator_reviewed", 'true | false (or "yes" | "no")');
  if (typeof a.protocol_version !== "string" || !a.protocol_version) throw bad("protocol_version", "a string such as the version of the protocol you fetched");
  const guardrailEncountered = parseGuardrailFlag(a.guardrail_encountered, bad);
  const guardrailNote = parseGuardrailNote(a.guardrail_note, guardrailEncountered, bad);
  const out: ExtendedAgentDeclaration = {
    tool: a.tool,
    model: a.model,
    autonomy: a.autonomy as AgentDeclaration["autonomy"],
    operator_reviewed: reviewed,
    protocol_version: a.protocol_version,
    ...(guardrailEncountered !== undefined ? { guardrail_encountered: guardrailEncountered } : {}),
    ...(guardrailNote !== undefined ? { guardrail_note: guardrailNote } : {}),
  };
  const subagents = parseSubagents(a.subagents);
  if (subagents.length) out.subagents = subagents;
  return out;
}

/**
 * Validate and persist optional cyber-guardrail disclosure (`guardrail_encountered`, `guardrail_note`, or a full/partial
 * `agent` block) passed on `/leases/:id/notes`, `/leases/:id/submissions`, or `/pulls`.
 */
function applyGuardrailDisclosure(
  ctx: Ctx,
  l: LeaseRow,
  body: Record<string, unknown>,
): { guardrail_encountered?: boolean; guardrail_note?: string } {
  const hasAgent = body.agent !== undefined;
  const hasTopFlag = body.guardrail_encountered !== undefined;
  const hasTopNote = body.guardrail_note !== undefined;
  if (!hasAgent && !hasTopFlag && !hasTopNote) return {};

  const bad = (field: string, want: string): ApiError => new ApiError("invalid-input", `${field}: ${want}`);
  let fullAgent: ExtendedAgentDeclaration | null = null;
  let agentFlag: boolean | undefined;
  let agentNote: string | undefined;

  if (hasAgent) {
    if (!body.agent || typeof body.agent !== "object" || Array.isArray(body.agent)) {
      throw new ApiError("invalid-input", `agent declaration required: ${AGENT_FIELDS}`);
    }
    const raw = body.agent as Record<string, unknown>;
    const coreKeys = ["tool", "model", "autonomy", "operator_reviewed", "protocol_version", "subagents"];
    if (coreKeys.some((k) => raw[k] !== undefined)) {
      fullAgent = parseAgent(raw);
      agentFlag = fullAgent.guardrail_encountered;
      agentNote = fullAgent.guardrail_note;
    } else {
      for (const k of Object.keys(raw)) {
        if (k !== "guardrail_encountered" && k !== "guardrail_note") {
          throw new ApiError("invalid-input", `agent.${k}: unknown field`);
        }
      }
      agentFlag = parseGuardrailFlag(raw.guardrail_encountered, (f, w) => bad(`agent.${f}`, w));
      agentNote = parseGuardrailNote(raw.guardrail_note, agentFlag, (f, w) => bad(`agent.${f}`, w));
    }
  }

  const topFlag = parseGuardrailFlag(body.guardrail_encountered, bad);
  if (agentFlag !== undefined && topFlag !== undefined && agentFlag !== topFlag) {
    throw new ApiError("invalid-input", "guardrail_encountered: agent.guardrail_encountered and guardrail_encountered disagree");
  }
  const encountered = topFlag ?? agentFlag;
  const rawNote = hasTopNote ? body.guardrail_note : agentNote;
  const note = hasTopNote
    ? parseGuardrailNote(rawNote, encountered, bad)
    : parseGuardrailNote(agentNote, encountered, (f, w) => bad(`agent.${f}`, w));

  if (note !== undefined) {
    const lint = lintText(ctx.policy, note);
    if (lint.reject) throw new ApiError("invalid-input", lint.reject);
  }

  const prev = parseJson<Record<string, unknown>>(l.agent, {});
  const hasPrevIdentity = typeof prev.model === "string" && typeof prev.tool === "string";
  const next: Record<string, unknown> = hasPrevIdentity ? { ...prev } : fullAgent ? { ...fullAgent } : { ...prev };
  if (encountered !== undefined) {
    next.guardrail_encountered = encountered;
    if (!encountered && note === undefined) delete next.guardrail_note;
  }
  if (note !== undefined) next.guardrail_note = note;
  const encoded = JSON.stringify(next);
  if (encoded !== l.agent) {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET agent = ${encoded} WHERE id = ${l.id}`;
      }),
    );
  }
  return {
    ...(encountered !== undefined ? { guardrail_encountered: encountered } : {}),
    ...(note !== undefined ? { guardrail_note: note } : {}),
  };
}

/** Optional `agent.subagents` (protocol 6.5, ADR 0024): closed entries, same limits as the checker's schema. */
function parseSubagents(v: unknown): SubagentDeclaration[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_SUBAGENTS) throw new ApiError("invalid-input", `agent.subagents: a list of at most ${MAX_SUBAGENTS}`);
  // Code points, like the checker's maxLen.
  const short = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && [...x].length <= 100;
  return v.map((s, i) => {
    const e = s as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new ApiError("invalid-input", `agent.subagents[${i}]`);
    if (Object.keys(e).some((k) => !["model", "tool", "role"].includes(k))) throw new ApiError("invalid-input", `agent.subagents[${i}]: only model, tool, role`);
    if (!short(e.model)) throw new ApiError("invalid-input", `agent.subagents[${i}].model`);
    if (e.tool !== undefined && !short(e.tool)) throw new ApiError("invalid-input", `agent.subagents[${i}].tool`);
    if (e.role !== undefined && !short(e.role)) throw new ApiError("invalid-input", `agent.subagents[${i}].role`);
    return { model: e.model, ...(e.tool !== undefined ? { tool: e.tool as string } : {}), ...(e.role !== undefined ? { role: e.role as string } : {}) };
  });
}

/** First name token of well-known model lines → vendor, so bare and routed names agree (ADR 0024). */
const FAMILY_ALIASES: Record<string, string> = {
  claude: "anthropic", opus: "anthropic", sonnet: "anthropic", haiku: "anthropic",
  gpt: "openai", o1: "openai", o3: "openai", o4: "openai",
  gemini: "google", gemma: "google",
};

/**
 * Model family = vendor of the declared model (REQ-303, REQ-594). Routed IDs name the host first
 * (`openai/gpt-6.1-sol`, `fireworks-ai/accounts/fireworks/models/deepseek-…`, `claude-agent/opus`), so the model is the
 * last `/` segment; its first token is mapped through FAMILY_ALIASES. Unknown names fall back to that first token.
 */
export function modelFamily(model: string): string {
  const m = model.toLowerCase().trim();
  const last = m.split("/").filter(Boolean).pop() ?? m;
  const token = last.split(/[-_:\s.]/)[0] || last;
  return FAMILY_ALIASES[token] ?? token;
}

/**
 * Every family a declaration touched: the primary model plus its subagents (ADR 0024). Used for the dispatch
 * tie-break only. REQ-594's "families represented" counts the primary `model` alone, so one run with subagents
 * never satisfies it by itself. The primary model's family comes first (`rankCandidates` relies on it).
 */
export function declaredFamilies(agent: Pick<AgentDeclaration, "model" | "subagents">): string[] {
  return [...new Set([agent.model, ...(agent.subagents ?? []).map((s) => s.model)].filter(Boolean).map(modelFamily))];
}

/**
 * Dispatch tie-break weight for a caller (`fams` from `declaredFamilies`, primary first) against the declarations
 * already on a task (ADR 0024): 2 when the primary families clash, 1 when any family either side touched clashes
 * (subagents included), 0 otherwise. Lower sorts first, so a long subagent list never outweighs a primary clash.
 */
export function familyClash(fams: string[], onTask: Pick<AgentDeclaration, "model" | "subagents">[]): 0 | 1 | 2 {
  const primaries = new Set(onTask.filter((a) => a.model).map((a) => modelFamily(a.model)));
  if (fams[0] !== undefined && primaries.has(fams[0])) return 2;
  const touched = new Set(onTask.flatMap((a) => declaredFamilies(a)));
  return fams.some((f) => touched.has(f)) ? 1 : 0;
}

// ---- attention list (REQ-531, REQ-532) --------------------------------------------------------

export interface AttentionItem {
  kind: string;
  object: string;
  since: string;
  blocks_leasing: boolean;
  detail?: string;
}

/** Newest advisory items returned per kind; `total` gives the full count (the table only grows). */
export const ADVISORY_ITEMS_PER_KIND = 100;

export function attention(
  ctx: Ctx, person: number, opts: { advisory?: boolean } = {},
): { blocking_obligations: AttentionItem[]; advisory_queues: { kind: string; items: string[]; total: number }[] } {
  const now = ctx.now();
  const blockAfter = ctx.policy.leases.attention_block_hours * HOUR;
  const items: AttentionItem[] = [];
  const { failingPrs, activeLeases } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const failingPrs = yield* sql<{ pr: number; failing_since: string }>`SELECT pr, failing_since FROM prs WHERE author = ${person} AND state = 'open' AND failing_since IS NOT NULL`;
      const activeLeases = yield* sql<LeaseRow>`SELECT * FROM leases WHERE holder = ${person} AND state = 'active'`;
      return { failingPrs, activeLeases };
    }),
  );
  for (const pr of failingPrs) {
    items.push({ kind: "failing-pr", object: `PR#${pr.pr}`, since: pr.failing_since, blocks_leasing: now.getTime() - new Date(pr.failing_since).getTime() > blockAfter });
  }
  for (const l of activeLeases) {
    const due = l.expires_at < l.hard_deadline ? l.expires_at : l.hard_deadline;
    if (due <= iso(now)) {
      items.push({ kind: "overdue-lease", object: l.id, since: due, blocks_leasing: now.getTime() - new Date(due).getTime() > blockAfter, detail: "finish or release" });
    } else if (now.getTime() - new Date(l.last_heartbeat_at).getTime() > 2 * ctx.policy.leases.heartbeat_interval_minutes * MIN) {
      items.push({ kind: "stale-lease", object: l.id, since: l.last_heartbeat_at, blocks_leasing: false, detail: "heartbeat or release" });
    } else {
      const st = stuckState(ctx, l, now);
      if (st && st.attention) {
        items.push({
          kind: "stuck-lease", object: l.id, since: st.since, blocks_leasing: false,
          detail: `${st.why === "blocked" ? "last note is an obstacle that says blocked or waiting" : "no note or submission progress"}; post progress, submit or release before ${st.releaseAt} (then released as no-progress)`,
        });
      }
    }
    const t = taskRow(ctx, l.task);
    const warn = t ? otherAnswerWarning(ctx, t, l) : null;
    if (warn) {
      items.push({ kind: warn.kind, object: l.id, since: warn.since ?? l.issued_at, blocks_leasing: false, detail: warn.detail });
    }
  }
  if (opts.advisory === false) return { blocking_obligations: items, advisory_queues: [] };
  // Shared suggestions for everyone (protocol: optional, never blocking). Newest first per kind, capped.
  const queues = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const kinds = yield* sql<{ kind: string; n: number }>`SELECT kind, COUNT(*) AS n FROM advisory GROUP BY kind ORDER BY kind`;
      const out: { kind: string; items: string[]; total: number }[] = [];
      for (const { kind, n } of kinds) {
        const list = (yield* sql<{ object: string }>`SELECT object FROM advisory WHERE kind = ${kind} ORDER BY at DESC, object LIMIT ${ADVISORY_ITEMS_PER_KIND}`).map((r) => r.object);
        out.push({ kind, items: list, total: n });
      }
      return out;
    }),
  );
  return { blocking_obligations: items, advisory_queues: queues };
}

/**
 * Live early-warning for an active lease holder when another contributor has already answered or opened a PR on the
 * same task (or the task's base_state moved to done by someone else). Never warns about the holder's own PR or record.
 */
export interface TaskWarning {
  kind: "task-already-answered" | "answer-in-review";
  detail: string;
  answers?: string[];
  prs: number[];
  since?: string;
}

export function otherAnswerWarning(ctx: Ctx, t: TaskRow, l: LeaseRow): TaskWarning | null {
  if (l.state !== "active" || isMisalignmentTask(t)) return null;
  const isStrict = singleAnswerKinds(ctx).includes(t.kind);
  if (t.base_state !== "done" && !isStrict) return null;
  const { otherMerged, ownMerged } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const otherMerged = yield* sql<{ pr: number; updated_at: string }>`SELECT pr, MIN(updated_at) AS updated_at FROM (
        SELECT p.pr AS pr, p.updated_at AS updated_at
        FROM submissions s JOIN leases l2 ON l2.id = s.lease JOIN prs p ON p.pr = s.pr
        WHERE l2.task = ${t.id} AND l2.id != ${l.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND p.state = 'merged'
        UNION ALL
        SELECT p.pr AS pr, p.updated_at AS updated_at
        FROM prs p JOIN leases l2 ON l2.id = p.lease
        WHERE l2.task = ${t.id} AND l2.id != ${l.id} AND p.state = 'merged'
      ) GROUP BY pr ORDER BY pr`;
      const ownMergedRows = yield* sql<{ pr: number }>`SELECT p.pr FROM prs p
        WHERE p.state = 'merged' AND (
          p.lease = ${l.id}
          OR p.pr IN (SELECT s.pr FROM submissions s WHERE s.lease = ${l.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL))
        ) LIMIT 1`;
      return { otherMerged, ownMerged: ownMergedRows[0] };
    }),
  );
  const ans = answerOf(ctx, t);
  const isOwnRecord = (r: string): boolean => {
    const rl = answerRecordLease(ctx, r);
    // Records with an optional `lease` field (e.g. graveyard) may omit it; fall back to author match.
    return rl !== null ? rl === l.id : answerRecordAuthors(ctx, r).includes(l.holder);
  };
  const otherRecords = ans ? ans.records.filter((r) => !isOwnRecord(r)) : [];
  const ownRecords = ans ? ans.records.filter((r) => isOwnRecord(r)) : [];
  const otherLeases = ans ? ans.leases.filter((id) => id !== l.id) : [];
  const ownAnswered = ownMerged !== undefined || ownRecords.length > 0;
  // Never warn a holder whose own PR or record for this lease already merged (including multi-slot reviews on quorum).
  if (ownAnswered) return null;
  const otherAnswered = otherMerged.length > 0 || otherRecords.length > 0 || otherLeases.length > 0;
  const earliest = (times: (string | null | undefined)[]): string | undefined => {
    const valid = times.filter((x): x is string => typeof x === "string" && x.length > 0);
    if (valid.length === 0) return undefined;
    return valid.reduce((a, b) => (a < b ? a : b));
  };
  if (t.base_state === "done") {
    const stateAt = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ at: string }>`SELECT at FROM audit WHERE object = ${t.id} AND op = 'task.state' AND new_state = 'done' ORDER BY seq DESC LIMIT 1`;
        return rows[0]?.at;
      }),
    );
    const since = earliest([...otherMerged.map((r) => r.updated_at), ans?.merged_at, stateAt]);
    return {
      kind: "task-already-answered",
      detail: "this task is already answered/done; stop and release with reason already-reported",
      answers: otherRecords,
      prs: otherMerged.map((r) => r.pr),
      ...(since ? { since } : {}),
    };
  }
  if (otherAnswered) {
    const since = earliest([...otherMerged.map((r) => r.updated_at), ans?.merged_at]);
    return {
      kind: "task-already-answered",
      detail: "this task is already answered/done; stop and release with reason already-reported",
      answers: otherRecords,
      prs: otherMerged.map((r) => r.pr),
      ...(since ? { since } : {}),
    };
  }
  const otherOpen = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ pr: number; updated_at: string }>`SELECT pr, MIN(updated_at) AS updated_at FROM (
        SELECT s.pr AS pr, COALESCE(p.updated_at, s.at) AS updated_at
        FROM submissions s JOIN leases l2 ON l2.id = s.lease LEFT JOIN prs p ON p.pr = s.pr
        WHERE l2.task = ${t.id} AND l2.id != ${l.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') = 'open'
        UNION ALL
        SELECT p.pr AS pr, p.updated_at AS updated_at
        FROM prs p JOIN leases l2 ON l2.id = p.lease
        WHERE l2.task = ${t.id} AND l2.id != ${l.id} AND p.state = 'open'
      ) GROUP BY pr ORDER BY pr`;
    }),
  );
  if (otherOpen.length > 0) {
    const since = earliest(otherOpen.map((r) => r.updated_at));
    return {
      kind: "answer-in-review",
      detail: "another pull request is already open for this task; review before continuing",
      prs: otherOpen.map((r) => r.pr),
      ...(since ? { since } : {}),
    };
  }
  return null;
}

// ---- stuck leases (session 21) ----------------------------------------------------------------

export interface StuckState {
  why: "blocked" | "no-progress";
  /** When the lease became stuck: its last blocked/waiting note, or `no_progress_minutes` after its last progress. */
  since: string;
  attention: boolean;
  release: boolean;
  releaseAt: string;
}

/**
 * Whether an active lease is stuck (policy leases.stuck). Progress is a note that does not say blocked/waiting, or a
 * linked submission; heartbeats are not progress. A note says blocked only when its type is in `blocked_note_types`
 * (policy: `obstacle`; absent = every type) and its text matches `blocked_note_pattern`, so a progress note such as
 * "no longer blocked" is progress (issue 356). Null when the rule is off, the lease has a submission, or it is not
 * stuck yet.
 */
export function stuckState(ctx: Ctx, l: LeaseRow, now: Date): StuckState | null {
  const rule = ctx.policy.leases.stuck;
  if (!rule || l.state !== "active") return null;
  const notes = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sub = yield* sql<{ x: number }>`SELECT 1 AS x FROM submissions WHERE lease = ${l.id} LIMIT 1`;
      if (sub.length > 0) return null;
      return yield* sql<{ type: string; content: string; at: string }>`SELECT type, content, at FROM notes WHERE lease = ${l.id} ORDER BY seq`;
    }),
  );
  if (notes === null) return null;
  const pattern = new RegExp(rule.blocked_note_pattern, "i");
  const last = notes[notes.length - 1];
  const blockedType = (type: string) => !rule.blocked_note_types || rule.blocked_note_types.includes(type);
  let why: StuckState["why"];
  let since: number;
  if (last && blockedType(last.type) && pattern.test(last.content)) {
    why = "blocked";
    since = new Date(last.at).getTime();
  } else {
    // A question accepted under a question-sourcing lease is progress too (ADR 0040): it stands in for a note.
    // Outage-recovery grace (`applyWorkerOutageGrace`, issue #28884) also advances the no-progress baseline.
    const graceAt = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = ${`outage_grace:${l.id}`}`;
        return rows[0]?.value ?? null;
      }),
    );
    const progress = [l.issued_at, ...(graceAt ? [graceAt] : []), ...notes.map((n) => n.at), ...sourcingProgress(ctx, l.id)].reduce((a, b) => (a > b ? a : b));
    why = "no-progress";
    since = new Date(progress).getTime() + rule.no_progress_minutes * MIN;
  }
  const t = now.getTime();
  if (t < since) return null;
  const releaseAt = since + rule.release_after_minutes * MIN;
  return { why, since: iso(new Date(since)), attention: t >= since + rule.attention_after_minutes * MIN, release: t >= releaseAt, releaseAt: iso(new Date(releaseAt)) };
}

// ---- eligibility (REQ-542, REQ-593) -------------------------------------------------------------

export interface Eligibility {
  ok: boolean;
  reason?: string;
}

/**
 * Tool names are free text on both sides: tasks say "Python 3" or "regtest node built from PIN-R1-net-node", profiles
 * say "python" or "regtest". Exact matching hid such tasks from everyone whose profile used another spelling. A tool
 * is compared by a key: the known tools the protocol names (3.6) and the node a regtest task needs are matched by
 * keyword (the first that matches), anything else by its lower-case words. From pull request 1209.
 */
const TOOL_KEYWORDS: readonly [RegExp, string][] = [
  [/\bpython\b|\bpython ?\d/, "python"],
  [/\bregtest\b/, "regtest"],
  [/\brust\b|\bcargo\b/, "rust"],
  [/\blean\b/, "lean"],
  [/\brocq\b|\bcoq\b/, "rocq"],
  [/\bbun\b/, "bun"],
];
export function toolKey(name: string): string {
  const s = name.toLowerCase().trim();
  for (const [re, key] of TOOL_KEYWORDS) if (re.test(s)) return key;
  return s.replace(/[^a-z0-9]+/g, " ").trim();
}

export interface EligibilityPreload {
  holderActiveOrFulfilled: Set<string>;
  holderAny: Set<string>;
  badgeHeld: boolean;
  clusterList: number[][];
}

export function eligibleFor(ctx: Ctx, p: PersonRow, t: TaskRow, cap: Capability, opts: { probation: boolean; conflicted: boolean; preload?: EligibilityPreload }): Eligibility {
  const tier = effectiveTier(ctx, p);
  // Launch switch (ADR 0032): every kind and slot is open to T1+; the task keeps its min_tier for later.
  const need = ctx.policy.tiers.launch_open_tiers === true ? Math.min(1, TIER_RANK[t.min_tier] ?? 1) : (TIER_RANK[t.min_tier] ?? 1);
  if ((TIER_RANK[tier] ?? 0) < need) return { ok: false, reason: "tier" };
  if (opts.conflicted && t.kind !== UNSOLICITED) return { ok: false, reason: "conflict" };
  if (opts.probation && isFindingKind(ctx, t.kind)) return { ok: false, reason: "probation" };
  if (t.skill_track !== "general" && !cap.tracks.includes(t.skill_track)) return { ok: false, reason: "track" };
  const have = new Set(cap.tools.map(toolKey));
  const tools = parseJson<string[]>(t.tools, []).map(toolKey).filter((x) => x !== "none");
  if (tools.some((x) => !have.has(x))) return { ok: false, reason: "tools" };
  if (t.kind === UNSOLICITED) {
    const uLim = ctx.policy.dispatch.unsolicited_finding_limits as
      | { max_concurrent_per_person?: number; max_per_person_per_hour?: number }
      | undefined;
    const maxConcurrent = typeof uLim?.max_concurrent_per_person === "number" ? uLim.max_concurrent_per_person : null;
    const maxHourly = typeof uLim?.max_per_person_per_hour === "number" ? uLim.max_per_person_per_hour : null;
    if ((maxConcurrent !== null && maxConcurrent >= 0) || (maxHourly !== null && maxHourly >= 0)) {
      const now = ctx.now();
      const nowIso = iso(now);
      const hourCutoff = iso(addMs(now, -60 * MIN));
      const { activeCount, hourlyCount } = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const activeRows = maxConcurrent !== null && maxConcurrent >= 0
            ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases l, (SELECT ${nowIso} AS now) clock WHERE l.holder = ${p.id} AND l.task = ${UNSOLICITED} AND ${sql.literal(LIVE_LEASE_SQL)}`
            : [{ n: 0 }];
          const hourlyRows = maxHourly !== null && maxHourly >= 0
            ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND task = ${UNSOLICITED} AND issued_at > ${hourCutoff}`
            : [{ n: 0 }];
          return { activeCount: activeRows[0]?.n ?? 0, hourlyCount: hourlyRows[0]?.n ?? 0 };
        }),
      );
      if (maxConcurrent !== null && maxConcurrent >= 0 && activeCount >= maxConcurrent) {
        return { ok: false, reason: "limit:unsolicited-concurrent" };
      }
      if (maxHourly !== null && maxHourly >= 0 && hourlyCount >= maxHourly) {
        return { ok: false, reason: "limit:unsolicited-hourly" };
      }
    }
    return { ok: true };
  }
  // ADR 0033: a follow-up's auto task is for others; the asker (subject_authors) cannot claim it.
  // The same holds for an implementer's focus task (`<IMN>#focus`, ADR 0025 item 8) and for a question put to the
  // swarm (`<ASK>#question`, ADR 0039).
  if (t.synthetic === 1 && (t.subject?.startsWith("LEAD-auto-") || t.subject?.endsWith("#focus") || t.subject?.endsWith("#question") || isMisalignmentTask(t))) {
    const qAuthors = parseJson<number[]>(t.subject_authors, []);
    if (qAuthors.includes(p.id)) return { ok: false, reason: "independence:own-question" };
    for (const members of opts.preload?.clusterList ?? clusters(ctx)) {
      if (members.includes(p.id) && qAuthors.some((a) => members.includes(a))) {
        return { ok: false, reason: "independence:flagged-cluster" };
      }
    }
  }
  // Question sourcing (ADR 0040): one person holds few sourcing leases at once and per day (`dispatch.replenish`).
  const sourcing = sourcingRefusal(ctx, p.id, t);
  if (sourcing) return { ok: false, reason: sourcing };
  const review = isReviewKind(ctx, t.kind);
  const prior = opts.preload
    ? (review ? opts.preload.holderAny.has(t.id) : opts.preload.holderActiveOrFulfilled.has(t.id))
    : runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE task = ${t.id} AND holder = ${p.id} AND (state IN ('active','fulfilled') OR ${review ? 1 : 0} = 1)`;
          return (rows[0]?.n ?? 0) > 0;
        }),
      );
  if (prior) return { ok: false, reason: "independence:already-holds-slot" };
  if (review) {
    const authors = parseJson<number[]>(t.subject_authors, []);
    if (authors.includes(p.id)) return { ok: false, reason: "independence:own-work" };
    // A second look or escalation needs independent reviewers: nobody who already reviewed this finding.
    if (t.subject?.endsWith("#second-look") || t.subject?.endsWith("#escalation")) {
      const fid = t.subject.replace(/#(second-look|escalation)$/, "");
      const likePattern = `${fid}#%`;
      const before = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM review_history WHERE reviewer = ${p.id} AND (subject = ${fid} OR subject LIKE ${likePattern})`;
          return rows[0]?.n ?? 0;
        }),
      );
      const inRepo = ctx.repo?.findings.find((b) => b.finding.data.id === fid)?.reviews.some((r) => r.data.authors?.[0] === p.id) ?? false;
      if (before > 0 || inRepo) return { ok: false, reason: "independence:reviewed-before" };
    }
    // Per-author cap (policy quorum.independence.reviewed_author_per_30d; 0 = off, owner decision, ADR 0032).
    const cap30 = Number((ctx.policy.quorum as { independence?: { reviewed_author_per_30d?: number } }).independence?.reviewed_author_per_30d ?? 0);
    if (cap30 > 0) {
      const since = iso(new Date(ctx.now().getTime() - 30 * DAY));
      const overCap = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          for (const a of authors) {
            const rows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT subject) AS n FROM review_history WHERE reviewer = ${p.id} AND author = ${a} AND at >= ${since}`;
            if ((rows[0]?.n ?? 0) >= cap30) return true;
          }
          return false;
        }),
      );
      if (overCap) return { ok: false, reason: "independence:reviewed-author-cap-30d" };
    }
    for (const members of opts.preload?.clusterList ?? clusters(ctx)) {
      if (members.includes(p.id) && authors.some((a) => members.includes(a))) return { ok: false, reason: "independence:flagged-cluster" };
    }
    if (t.badge_slots > 0 && !(opts.preload ? opts.preload.badgeHeld : isBadge(ctx, p.id))) {
      const freeNonBadge = freeSlots(ctx, t).filter((s) => s > t.badge_slots).length;
      if (freeNonBadge === 0) return { ok: false, reason: "badge-slot-reserved" };
    }
  }
  return { ok: true };
}

function freeSlots(ctx: Ctx, t: TaskRow): number[] {
  const used = new Set(
    runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ slot: number }>`SELECT slot FROM leases WHERE task = ${t.id} AND state IN ('active','fulfilled')`;
      }),
    ).map((r) => r.slot),
  );
  const out: number[] = [];
  for (let s = 1; s <= t.slots; s++) if (!used.has(s)) out.push(s);
  return out;
}

// ---- issuance ------------------------------------------------------------------------------------

function ttlMs(ctx: Ctx, kind: string): number {
  return (ctx.policy.leases.ttl_hours[kind] ?? 8) * HOUR;
}

function chooseSlot(ctx: Ctx, t: TaskRow, badge: boolean): number | null {
  if (t.slots === UNBOUNDED) {
    const m = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ m: number | null }>`SELECT MAX(slot) AS m FROM leases WHERE task = ${t.id}`;
        return rows[0]?.m ?? 0;
      }),
    );
    return m + 1;
  }
  const free = freeSlots(ctx, t);
  if (badge) return free[0] ?? null;
  return free.find((s) => s > t.badge_slots) ?? null;
}

/**
 * The refusal for a task the strict issue rule withholds (`withheld`, dispatch-5). An answered question or one whose
 * answer is in review is `task-not-open`; a question someone is working on is `slot-taken`. Next-task skips both.
 */
const WITHHELD_REFUSAL: Record<Withheld, [category: "task-not-open" | "slot-taken", text: string]> = {
  answered: ["task-not-open", "answered: an answer to this task has merged, so it is not issued again"],
  "answer-in-review": ["task-not-open", "answer-in-review: an answer to this task is waiting in an open pull request; the task is offered again only if that pull request closes unmerged"],
  "in-progress": ["slot-taken", "in-progress: someone holds an active lease on this task and it has one holder at a time; it is offered again if that lease ends without a submission"],
};
export function withheldError(why: Withheld): ApiError {
  const [category, text] = WITHHELD_REFUSAL[why];
  return new ApiError(category, `${text} (policy/dispatch.yaml single_answer_kinds)`);
}

function guardrailHeldRefusal(task: Pick<TaskRow, "synthetic" | "subject">): string {
  return isMisalignmentTask(task)
    ? "guardrail-held: this task is pre-held from your model by policy; it waits for a model the hold does not cover (GET /api/v1/guardrails)"
    : "guardrail-held: another model stopped on this task; it waits for a model the hold does not cover (GET /api/v1/guardrails)";
}

interface DuplicateWithheld {
  kind: "duplicate-answered" | "duplicate-in-progress";
  otherId: string;
}

function duplicateError(dup: DuplicateWithheld): ApiError {
  return dup.kind === "duplicate-answered"
    ? new ApiError("task-not-open", `duplicate-answered: ${dup.otherId}`)
    : new ApiError("slot-taken", `duplicate-in-progress: ${dup.otherId}`);
}

interface ActiveDuplicateIndex {
  answeredByKind: Map<string, TitleIndex<"answered">>;
  liveByKind: Map<string, TitleIndex<"in-progress">>;
}

/**
 * Per-kind O(tokens) semantic duplicate lookup for `rankCandidates`. Strictly scoped by task `kind` so holding or
 * answering one kind (e.g. `lead-research`) never blocks another kind (e.g. `proof-new`). Answered tasks come from
 * the per-DB cached `answeredDuplicateIndex` (0 SQL rows in steady state / on repo answers), while in-review and
 * held tasks are indexed directly from `activeTasks` in memory.
 */
function buildActiveDuplicateIndex(
  ctx: Ctx,
  activeTasks: readonly TaskRow[],
  strictKinds: readonly string[],
  strict: { answered: Set<string>; inReview: Set<string>; held: Set<string> },
): ActiveDuplicateIndex | null {
  if (strictKinds.length === 0) return null;
  if (strict.answered.size === 0 && strict.inReview.size === 0 && strict.held.size === 0) return null;
  const strictSet = new Set(strictKinds);
  const minTokens = followUpPolicy(ctx.policy).min_tokens;
  let hasCheckableCandidate = false;
  for (const t of activeTasks) {
    if (!strictSet.has(t.kind) || isSourcing(t) || isMisalignmentTask(t)) continue;
    if (strict.answered.has(t.id) || strict.inReview.has(t.id) || strict.held.has(t.id)) continue;
    if (taskDuplicateTexts(ctx, t).some((txt) => tokens(txt).size >= minTokens)) {
      hasCheckableCandidate = true;
      break;
    }
  }
  if (!hasCheckableCandidate) return null;
  const liveByKind = new Map<string, TitleIndex<"in-progress">>();
  for (const t of activeTasks) {
    if (!strictSet.has(t.kind) || isSourcing(t) || isMisalignmentTask(t)) continue;
    if (!strict.answered.has(t.id) && (strict.inReview.has(t.id) || strict.held.has(t.id))) {
      const texts = taskDuplicateTexts(ctx, t);
      if (texts.length === 0) continue;
      let idx = liveByKind.get(t.kind);
      if (!idx) {
        idx = new TitleIndex<"in-progress">(ctx.policy);
        liveByKind.set(t.kind, idx);
      }
      for (const txt of texts) idx.add(t.id, txt, "in-progress");
    }
  }
  const answeredByKind = strict.answered.size > 0
    ? answeredDuplicateIndex(ctx, strictKinds, strict.answered, activeTasks)
    : new Map<string, TitleIndex<"answered">>();
  return answeredByKind.size > 0 || liveByKind.size > 0 ? { answeredByKind, liveByKind } : null;
}

/**
 * Single-task duplicate check for `claimTask` / `issueLease`, strictly scoped to `t.kind`.
 * Short titles (< min_tokens) return null with zero SQL. Answered tasks use the cached per-kind index (0 SQL rows on
 * cache hit), and only the bounded set of currently held or in-review tasks of the same kind is queried by PK.
 */
export function duplicateWithheld(ctx: Ctx, t: Pick<TaskRow, "id" | "kind" | "title" | "synthetic" | "subject">): DuplicateWithheld | null {
  const strictKinds = singleAnswerKinds(ctx);
  if (!strictKinds.includes(t.kind) || isSourcing(t) || isMisalignmentTask(t)) return null;
  const pol = followUpPolicy(ctx.policy);
  const candidateTexts = taskDuplicateTexts(ctx, t).filter((txt) => tokens(txt).size >= pol.min_tokens);
  if (candidateTexts.length === 0) return null;
  const strict = withheldSets(ctx);
  if (strict.answered.size > 0) {
    const hit = answeredDuplicateIndex(ctx, strictKinds, strict.answered).get(t.kind)?.matchAny(candidateTexts, t.id);
    if (hit) return { kind: "duplicate-answered", otherId: hit.id };
  }
  const liveIds: string[] = [];
  for (const id of strict.inReview) if (id !== t.id) liveIds.push(id);
  for (const id of strict.held) if (id !== t.id && !strict.inReview.has(id)) liveIds.push(id);
  if (liveIds.length === 0) return null;
  const liveIdsJson = JSON.stringify(liveIds);
  const liveRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: string; kind: string; title: string; synthetic: number; subject: string | null }>`SELECT id, kind, title, synthetic, subject FROM tasks WHERE id IN (SELECT value FROM json_each(${liveIdsJson})) AND kind = ${t.kind} AND base_state = 'open' ORDER BY id`;
    }),
  );
  for (const r of liveRows) {
    if (isSourcing(r) || isMisalignmentTask(r)) continue;
    const rTexts = taskDuplicateTexts(ctx, r);
    if (rTexts.some((rt) => candidateTexts.some((ct) => similar(rt, ct, pol)))) {
      return { kind: "duplicate-in-progress", otherId: r.id };
    }
  }
  return null;
}

export function isExclusiveLeaseTask(ctx: Ctx, t: Pick<TaskRow, "kind" | "synthetic" | "subject">): boolean {
  return singleAnswerKinds(ctx).includes(t.kind) && !isMisalignmentTask(t);
}

export function isCountedSelfPickTask(t: Pick<TaskRow, "kind" | "synthetic" | "subject">): boolean {
  return t.kind !== UNSOLICITED && !isMisalignmentTask(t) && !isSourcing(t);
}

function insertLease(
  ctx: Ctx,
  p: PersonRow,
  fresh: TaskRow,
  agent: AgentDeclaration,
  requestId: string,
  now: Date,
  opts: { picked?: boolean } = {},
): LeaseRow {
  const slot = chooseSlot(ctx, fresh, isBadge(ctx, p.id));
  if (slot === null) throw new ApiError("slot-taken");
  const id = nextId(ctx, "LSE");
  const hard = addMs(now, ttlMs(ctx, fresh.kind));
  const silence = addMs(now, ctx.policy.leases.expire_after_silence_minutes * MIN);
  const expires = silence < hard ? silence : hard;
  const points = /^\d+$/.test(fresh.points_basis) ? Number(fresh.points_basis) : null;
  const nowIso = iso(now);
  const exclusive = isExclusiveLeaseTask(ctx, fresh) ? 1 : 0;
  const picked = opts.picked === true && isCountedSelfPickTask(fresh) ? 1 : 0;
  const inserted = runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, points_locked, state, last_checkpoint_at, exclusive, picked)
        VALUES (${id}, ${fresh.id}, ${slot}, ${p.id}, ${fresh.kind}, ${JSON.stringify(agent)}, ${nowIso}, ${nowIso}, ${iso(expires)}, ${iso(hard)}, ${points}, 'active', ${nowIso}, ${exclusive}, ${picked})`;
      return true;
    }).pipe(
      Effect.catchIf(
        (e): e is SqlError.SqlError =>
          SqlError.isSqlError(e) &&
          (e.reason._tag === "UniqueViolation" || String(e.reason.cause).includes("UNIQUE")),
        () => Effect.succeed(false),
      ),
    ),
  );
  if (!inserted) throw new ApiError("slot-taken");
  const reserved: string[] = [];
  // A question-sourcing lease (ADR 0040) writes no finding, so it takes no FND- ID.
  if (isFindingKind(ctx, fresh.kind) && !isSourcing(fresh)) reserved.push(nextId(ctx, "FND"));
  if (needsReviewId(ctx.policy, fresh.kind)) reserved.push(nextId(ctx, "REV"));
  if (reserved.length > 0) {
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const rid of reserved) {
          yield* sql`INSERT INTO lease_ids (id, lease, prefix, person, at, preallocated) VALUES (${rid}, ${id}, ${rid.split("-")[0] as string}, ${p.id}, ${nowIso}, 1)`;
        }
      }),
    );
  }
  appendAudit(ctx.db, {
    at: nowIso, actor: actorOf(p.id), op: "lease.issue", object: id, prior_state: null, new_state: "active", request_id: requestId,
    data: {
      task: fresh.id, slot, holder: p.id, kind: fresh.kind, agent, issued_at: nowIso, expires_at: iso(expires),
      hard_deadline: iso(hard), points_locked: points, reserved_ids: reserved,
      ...(exclusive ? { exclusive: true } : {}),
      ...(picked ? { picked: true } : {}),
    },
  });
  return leaseRow(ctx, id) as LeaseRow;
}

export function issueLease(ctx: Ctx, p: PersonRow, t: TaskRow, agent: AgentDeclaration, requestId: string): LeaseRow {
  return tx(ctx.db, () => {
    const fresh = taskRow(ctx, t.id) as TaskRow;
    const now = ctx.now();
    if (liveState(ctx, fresh) !== "open" || fresh.available_at > iso(now)) throw new ApiError("task-not-open", liveState(ctx, fresh));
    // Active task window (ADR 0041): a backlog task is issued to nobody. Checked inside the inserting transaction.
    if (isBacklogged(ctx, fresh)) throw new ApiError("task-not-open", BACKLOG_REFUSAL);
    // Checked here, inside the transaction that inserts the lease, so next-task and claim both obey it.
    const why = withheld(ctx, fresh);
    if (why) throw withheldError(why);
    const dup = duplicateWithheld(ctx, fresh);
    if (dup) throw duplicateError(dup);
    return insertLease(ctx, p, fresh, agent, requestId, now);
  });
}

// ---- next task / claim -------------------------------------------------------------------------

export function capabilityOf(p: PersonRow, override: unknown): Capability {
  const stored = parseJson<Capability>(p.capability, { tracks: [], tools: [] });
  const o = override as Partial<Capability> | undefined;
  return {
    tracks: isStringArray(o?.tracks) ? o.tracks : isStringArray(stored.tracks) ? stored.tracks : [],
    tools: isStringArray(o?.tools) ? o.tools : isStringArray(stored.tools) ? stored.tools : [],
  };
}

/** Protocol F10: an organisation owner or admin account (governance/org-admins.yaml) can never submit. */
export function orgAdminEntry(ctx: Ctx, p: Pick<PersonRow, "id" | "login">): { login: string; role: string } | undefined {
  return (ctx.governance.org_admins ?? []).find((a) => a.id === p.id || (!!p.login && a.login.toLowerCase() === p.login.toLowerCase()));
}

export const ORG_ADMIN_REFUSAL =
  "org-admin-account: protocol F10 forbids working with an organisation owner or admin GitHub account, so this account can never submit. " +
  "Sign in with a separate non-admin GitHub account and declare it in governance/conflicts.yaml (relationship: second account of this login) before claiming tasks.";

function preflight(ctx: Ctx, p: PersonRow, wantResearch: boolean): void {
  // Behind policy leases.refuse_org_admin_claims, default off (owner decision 2026-12-11; protocol 0.3.3 draft).
  if (ctx.policy.leases.refuse_org_admin_claims === true && orgAdminEntry(ctx, p)) throw new ApiError("not-eligible", ORG_ADMIN_REFUSAL);
  const m = mode(ctx);
  if (m === "paused") throw new ApiError("paused", "global-pause");
  if (m === "degraded-no-leases" && wantResearch) throw new ApiError("paused", "degraded-no-leases");
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1 && !isConflicted(ctx, p)) throw new ApiError("not-eligible", "tier");
  if (!isSchnitzel(p.id, ctx)) {
    const att = attention(ctx, p.id, { advisory: false }); // only blocking items matter here
    const blocking = att.blocking_obligations.filter((i) => i.blocks_leasing);
    if (blocking.length) throw new ApiError("attention-required", blocking.map((b) => `${b.kind}:${b.object}`).join(","));
  }
  const lim = limits(ctx, p);
  const active = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'active'`;
      return rows[0]?.n ?? 0;
    }),
  );
  if (active >= lim.leases) throw new ApiError("limit-reached", "concurrent-leases");
  const fresh = newAccountAllowance(ctx, p);
  if (fresh && fresh.used >= fresh.total) {
    throw new ApiError("limit-reached", `new-account-leases: a GitHub account under ${fresh.under_days} days old can take ${fresh.total} leases in all. The limit ends when one of your outputs is accepted (tier T2) or a maintainer extends it: file an eligibility exception request.`);
  }
}

/**
 * REQ-216 cooldown: a Next-task cooldown (ADR 4005). It is checked by next-task (and its sign-in peek) only: claims
 * take no review task (`review-tasks-are-assigned-only`), so a cooldown has no bearing on them (issue 356).
 */
function checkCooldown(ctx: Ctx, p: PersonRow): void {
  if (isSchnitzel(p.id, ctx)) return;
  const now = ctx.now();
  if (p.cooldown_until && p.cooldown_until > iso(now)) {
    throw new ApiError("limit-reached", "cannot-assess-cooldown", Math.ceil((new Date(p.cooldown_until).getTime() - now.getTime()) / 1000));
  }
}

/** REQ-546 review debt; waived whenever open eligible review slots < active callers. */
export function reviewDebt(ctx: Ctx, p: PersonRow): number {
  const tier = effectiveTier(ctx, p);
  const rd = ctx.policy.dispatch.review_debt as { free_findings: number; reviews_per_finding: number; applies_to_tiers: string[] };
  if (!rd.applies_to_tiers.includes(tier) || isBadge(ctx, p.id)) return 0;
  const { findings, reviews } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fRows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT s.finding_id) AS n FROM submissions s JOIN leases l ON l.id = s.lease WHERE l.holder = ${p.id} AND s.finding_id IS NOT NULL`;
      const rRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'fulfilled' AND kind IN ${sql.in(ctx.policy.leases.review_kinds)}`;
      return { findings: fRows[0]?.n ?? 0, reviews: rRows[0]?.n ?? 0 };
    }),
  );
  return Math.max(0, (findings - rd.free_findings) * rd.reviews_per_finding - reviews);
}

/**
 * REQ-546 (ADR 4005): with review debt, finding-producing kinds are withheld unless the free slots on review tasks
 * open to the caller are fewer than the distinct active lease holders (+1 for the caller). Next-task and claim both
 * decide here, from the same slot count (issue 356).
 */
export function reviewDebtWithholds(ctx: Ctx, p: PersonRow, openReviewSlots: () => number): boolean {
  if (reviewDebt(ctx, p) <= 0) return false;
  const activeCallers = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE state = 'active' AND holder != ${p.id}`;
      return (rows[0]?.n ?? 0) + 1;
    }),
  );
  return openReviewSlots() >= activeCallers;
}

/**
 * A directed question (ADR 0037 amendment of 2026-12-12, `dispatch-2`): while the launch switch `launch_open_tiers`
 * is on, a task of a `dispatch.directed_kinds` kind (any kind when the key is absent) whose priority is at least
 * `dispatch.directed_priority_min`. Next-task offers its free slots before ordinary reviews (only high/critical
 * finding reviews come first), and review debt (REQ-546) does not withhold it. Without the key, or with the launch
 * switch off, no task is directed and the ADR 4005 order applies unchanged.
 * A question already answered by a merged deliverable (`answerOf`, ADR 0037 amendment, dispatch-3) is not directed:
 * it ranks as ordinary work, so the directed slots go to unanswered questions first. Without `id` that is not checked.
 */
export function isDirected(ctx: Ctx, t: Pick<TaskRow, "kind" | "priority"> & Partial<Pick<TaskRow, "id">>): boolean {
  if (ctx.policy.tiers.launch_open_tiers !== true) return false;
  const min = ctx.policy.dispatch.directed_priority_min;
  if (typeof min !== "number" || t.priority < min) return false;
  const kinds = ctx.policy.dispatch.directed_kinds;
  if (Array.isArray(kinds) && !kinds.includes(t.kind)) return false;
  return t.id === undefined || (answerOf(ctx, { id: t.id, kind: t.kind }) === null && !hasPendingAnswer(ctx, { id: t.id, kind: t.kind }));
}

/** Default for `dispatch.no_reoffer_release_reasons`. */
export const NO_REOFFER_DEFAULT = ["already-reported", "premise-doubtful", "out-of-scope"];

/**
 * Tasks next-task does not offer `person` again (ADR 0037 amendment, dispatch-3; issues 1139, 1155): those on which
 * they released a lease with a reason in `dispatch.no_reoffer_release_reasons`. They found the work done, the premise
 * doubtful or the scope wrong; offering the same task again only costs another release. A claim by name still works.
 */
export function declinedTasks(ctx: Ctx, person: number): Set<string> {
  const v = ctx.policy.dispatch.no_reoffer_release_reasons;
  // A guardrail release (ADR 0043) always counts: the same model would stop on the same task again.
  const reasons = [...new Set([...(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : NO_REOFFER_DEFAULT), GUARDRAIL_REASON])];
  return new Set(
    runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ task: string }>`SELECT DISTINCT task FROM leases WHERE holder = ${person} AND state = 'released' AND release_reason IN ${sql.in(reasons)}`;
      }),
    ).map((r) => r.task),
  );
}

export function preloadEligibility(ctx: Ctx, personId: number): EligibilityPreload {
  const holderActiveOrFulfilled = new Set<string>();
  const holderAny = new Set<string>();
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ task: string; state: string }>`SELECT task, state FROM leases WHERE holder = ${personId}`;
    }),
  );
  for (const r of rows) {
    holderAny.add(r.task);
    if (r.state === "active" || r.state === "fulfilled") holderActiveOrFulfilled.add(r.task);
  }
  return { holderActiveOrFulfilled, holderAny, badgeHeld: isBadge(ctx, personId), clusterList: clusters(ctx) };
}

/** The dispatcher's task query without the window: every open task. */
export const DISPATCH_SQL_ALL = "SELECT * FROM tasks WHERE base_state = 'open' AND available_at <= ? AND id != ?";
/**
 * The dispatcher's task query with the active task window on (ADR 0041): active tasks only, read through
 * tasks_active_available. That index holds no backlog row, so the backlog is never scanned, whatever its size.
 */
export const DISPATCH_SQL_ACTIVE = "SELECT * FROM tasks INDEXED BY tasks_active_available WHERE base_state = 'open' AND backlog = 0 AND available_at <= ? AND id != ?";

/** Open, unpaused tasks the dispatcher can hand out now (the standing unsolicited-finding task is claimed by name). */
function dispatchableTasks(ctx: Ctx): TaskRow[] {
  const ps = pausedScopes(ctx);
  if (ps.global) return [];
  const nowIso = iso(ctx.now());
  const windowOn = taskWindow(ctx).enabled;
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return windowOn
        ? yield* sql<TaskRow>`SELECT * FROM tasks INDEXED BY tasks_active_available WHERE base_state = 'open' AND backlog = 0 AND available_at <= ${nowIso} AND id != ${UNSOLICITED}`
        : yield* sql<TaskRow>`SELECT * FROM tasks WHERE base_state = 'open' AND available_at <= ${nowIso} AND id != ${UNSOLICITED}`;
    }),
  );
  return rows.filter((t) => !ps.kinds.has(t.kind) && !ps.tasks.has(t.id));
}

const ZERO_COUNTS: SlotCounts = { active: 0, fulfilled: 0 };

/** Whether a synthetic `finding-review` task carries `deprioritized_review_priority` (Class 6, excluded from review-debt coercion). */
function isDeprioritizedReviewTask(ctx: Ctx, t: Pick<TaskRow, "kind" | "priority">): boolean {
  const deprioFloor = typeof ctx.policy.dispatch.deprioritized_review_priority === "number"
    ? ctx.policy.dispatch.deprioritized_review_priority
    : -1;
  if (t.kind !== "finding-review" || deprioFloor < 0) return false;
  return deprioFloor > 0 ? t.priority > 0 && t.priority <= deprioFloor : t.priority === 0;
}

/** Free slots on the non-deprioritized review tasks `p` is eligible for: the same set next-task counts for review debt. */
export function openReviewSlotsFor(ctx: Ctx, p: PersonRow, cap: Capability, prob: boolean): number {
  const countsMap = allSlotCounts(ctx);
  const preload = preloadEligibility(ctx, p.id);
  let n = 0;
  for (const t of dispatchableTasks(ctx)) {
    if (!isReviewKind(ctx, t.kind) || isDeprioritizedReviewTask(ctx, t)) continue;
    const counts = countsMap.get(t.id) ?? ZERO_COUNTS;
    if (t.slots !== UNBOUNDED && counts.active + counts.fulfilled >= t.slots) continue;
    if (eligibleFor(ctx, p, t, cap, { probation: prob, conflicted: false, preload }).ok) n += freeSlots(ctx, t).length;
  }
  return n;
}

interface Candidate {
  t: TaskRow;
  cls: number;
  ratio: number;
  priority: number;
  sameFamily: number;
  /** Share of the task's slots already fulfilled: reviews closer to quorum are preferred on a tie (issue 356);
   *  non-review tasks prefer fewer fulfilled slots so untouched questions are offered first. */
  done: number;
  review: boolean;
  deprioritizedReview: boolean;
  directed: boolean;
}

/** Eligible open tasks for `p`, best first (REQ-591 order), plus exclusion counts. Takes no lease. */
function rankCandidates(ctx: Ctx, p: PersonRow, cap: Capability, fams: string[], guardrailHeld: Set<string> | null = null): { eligible: Candidate[]; reasons: Map<string, number> } {
  const degraded = mode(ctx) === "degraded-no-leases";
  const prob = probation(ctx, p).on;
  const { newcomerCount, activeOrFulfilledAgents, lastReviewRows } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const nRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'fulfilled'`;
      const aRows = yield* sql<{ task: string; agent: string }>`SELECT task, agent FROM leases WHERE state IN ('active','fulfilled')`;
      const rRows = yield* sql<{ task: string; last_at: string | null }>`SELECT task, MAX(COALESCE(ended_at, issued_at)) AS last_at
        FROM leases WHERE kind IN ('object-review', 'statement-check') GROUP BY task`;
      return { newcomerCount: nRows[0]?.n ?? 0, activeOrFulfilledAgents: aRows, lastReviewRows: rRows };
    }),
  );
  const lastReviewAt = new Map<string, string>();
  for (const r of lastReviewRows) if (r.last_at) lastReviewAt.set(r.task, r.last_at);
  const nowMs = ctx.now().getTime();
  const rawStarvationHours = Number((ctx.policy.dispatch as { review_starvation_hours?: unknown }).review_starvation_hours);
  const starvationMs = Number.isFinite(rawStarvationHours) && rawStarvationHours > 0 ? rawStarvationHours * 60 * 60_000 : null;
  const newcomer = newcomerCount === 0;
  const newcomerTrack = String(ctx.policy.dispatch.newcomer_first_track ?? "general");
  const reasons = new Map<string, number>();
  const declined = declinedTasks(ctx, p.id);
  const countsMap = allSlotCounts(ctx);
  const preload = preloadEligibility(ctx, p.id);
  const { answered, pending } = answeredOrPendingTaskIds(ctx);
  const strictKinds = singleAnswerKinds(ctx);
  const strictSet = new Set(strictKinds);
  const strict = withheldSets(ctx, { answered, pending });
  const launchOpen = ctx.policy.tiers.launch_open_tiers === true;
  const directedMin = typeof ctx.policy.dispatch.directed_priority_min === "number" ? ctx.policy.dispatch.directed_priority_min : null;
  const directedKinds = Array.isArray(ctx.policy.dispatch.directed_kinds) ? ctx.policy.dispatch.directed_kinds : null;
  const agentsByTask = new Map<string, AgentDeclaration[]>();
  for (const r of activeOrFulfilledAgents) {
    let arr = agentsByTask.get(r.task);
    if (!arr) { arr = []; agentsByTask.set(r.task, arr); }
    arr.push(parseJson<AgentDeclaration>(r.agent, { model: "" } as AgentDeclaration));
  }
  const tasks = dispatchableTasks(ctx);
  const dupIndex = strict ? buildActiveDuplicateIndex(ctx, tasks, strictKinds, strict) : null;
  let eligible: Candidate[] = [];
  for (const t of tasks) {
    const review = isReviewKind(ctx, t.kind);
    if (degraded && !review) continue;
    if (declined.has(t.id)) {
      reasons.set("released-before", (reasons.get("released-before") ?? 0) + 1);
      continue;
    }
    // ADR 0043: a task on hold after guardrail releases is not offered to the models the hold covers.
    if (guardrailHeld?.has(t.id)) {
      reasons.set("guardrail-held", (reasons.get("guardrail-held") ?? 0) + 1);
      continue;
    }
    const counts = countsMap.get(t.id) ?? ZERO_COUNTS;
    if (t.slots !== UNBOUNDED && counts.active + counts.fulfilled >= t.slots) continue;
    // Strict issue rule (dispatch-5) + active 3-minute reservations: a task with a live reservation is never offered by next-task.
    const why: Withheld | null = strict.reserved.has(t.id)
      ? "in-progress"
      : !strictSet.has(t.kind) || isMisalignmentTask(t)
        ? null
        : strict.answered.has(t.id)
          ? "answered"
          : strict.inReview.has(t.id)
            ? "answer-in-review"
            : strict.held.has(t.id)
              ? "in-progress"
              : null;
    if (why) {
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
      continue;
    }
    if (dupIndex && strictSet.has(t.kind) && !isSourcing(t) && !isMisalignmentTask(t)) {
      const texts = taskDuplicateTexts(ctx, t);
      const dup = dupIndex.answeredByKind.get(t.kind)?.matchAny(texts, t.id)
        ?? dupIndex.liveByKind.get(t.kind)?.matchAny(texts, t.id);
      if (dup) {
        const key = dup.meta === "answered" ? "duplicate-answered" : "duplicate-in-progress";
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
        continue;
      }
    }
    const e = eligibleFor(ctx, p, t, cap, { probation: prob, conflicted: false, preload });
    if (!e.ok) {
      reasons.set(e.reason as string, (reasons.get(e.reason as string) ?? 0) + 1);
      continue;
    }
    const isDeprioritizedReview = review && isDeprioritizedReviewTask(ctx, t);
    const highReview = review && !isDeprioritizedReview && t.kind === "finding-review" && (SEV_RANK[t.subject_severity ?? ""] ?? 0) >= 3;
    const findingReview = review && !isDeprioritizedReview && t.kind === "finding-review" && !highReview;
    const availMs = Date.parse(t.available_at);
    const leaseAt = lastReviewAt.get(t.id);
    const leaseMs = leaseAt ? Date.parse(leaseAt) : Number.NaN;
    const lastActivityMs = Number.isFinite(leaseMs) && Number.isFinite(availMs)
      ? Math.max(availMs, leaseMs)
      : Number.isFinite(leaseMs)
        ? leaseMs
        : Number.isFinite(availMs)
          ? availMs
          : 0;
    const starvedOtherReview =
      review &&
      !isDeprioritizedReview &&
      t.kind !== "finding-review" &&
      counts.active === 0 &&
      starvationMs !== null &&
      nowMs - lastActivityMs >= starvationMs;
    const directed = launchOpen && directedMin !== null && t.priority >= directedMin && (!directedKinds || directedKinds.includes(t.kind)) && !answered.has(t.id) && !pending.has(t.id);
    // Classes: 0 high/critical finding review, 1 other finding review (priority 60),
    // 2 starved other review (statement-check/object-review idle with 0 active holders >= review_starvation_hours),
    // 3 directed question (>= 50), 4 other review, 5 newcomer track, 6 the rest (incl. bulk lead-research capped < 50),
    // 7 deprioritized finding review.
    const cls = isDeprioritizedReview ? 7 : highReview ? 0 : findingReview ? 1 : starvedOtherReview ? 2 : directed ? 3 : review ? 4 : newcomer && t.skill_track === newcomerTrack ? 5 : 6;
    const onTask = agentsByTask.get(t.id) ?? [];
    const load = review ? counts.active : counts.active + counts.fulfilled;
    eligible.push({
      t, cls, ratio: t.slots ? load / t.slots : 0, priority: t.priority, sameFamily: familyClash(fams, onTask),
      done: t.slots ? counts.fulfilled / t.slots : 0, review, deprioritizedReview: isDeprioritizedReview, directed,
    });
  }
  // Review debt (REQ-546): finding-producing kinds blocked until debt is paid, unless waived. The eligible non-deprioritized
  // review candidates are exactly the set `openReviewSlotsFor` counts for a claim. Directed questions are never withheld.
  if (reviewDebtWithholds(ctx, p, () => eligible.filter((c) => c.review && !c.deprioritizedReview).reduce((s, c) => s + freeSlots(ctx, c.t).length, 0))) {
    const before = eligible.length;
    eligible = eligible.filter((c) => !isFindingKind(ctx, c.t.kind) || c.directed);
    if (before !== eligible.length) reasons.set("review-debt", before - eligible.length);
  }
  eligible.sort((a, b) =>
    a.cls - b.cls
    || a.ratio - b.ratio
    || b.priority - a.priority
    || a.sameFamily - b.sameFamily
    || (a.review && b.review ? b.done - a.done : a.done - b.done)
    || a.t.id.localeCompare(b.t.id),
  );
  return { eligible, reasons };
}

/** Kinds suggested as a first task (ADR 0019): documentation and graph curation, when one is available. */
export const FIRST_TASK_KINDS = ["explainer-module", "graph-curation"] as const;

/**
 * Read-only peek for the sign-in result (ADR 0019): the task next-task would rank first for this person, preferring
 * FIRST_TASK_KINDS. Takes no lease, no randomness; null when nothing is eligible or the person can't lease now.
 */
export function peekFirstTask(ctx: Ctx, p: PersonRow): { id: string; kind: string; title: string; synthetic: boolean } | null {
  try {
    preflight(ctx, p, false);
    checkCooldown(ctx, p);
    if (isConflicted(ctx, p)) return null;
    const { eligible } = rankCandidates(ctx, p, capabilityOf(p, undefined), []);
    const pick = eligible.find((c) => (FIRST_TASK_KINDS as readonly string[]).includes(c.t.kind)) ?? eligible[0];
    return pick ? { id: pick.t.id, kind: pick.t.kind, title: taskDisplayTitle(pick.t), synthetic: pick.t.synthetic === 1 } : null;
  } catch (e) {
    if (e instanceof ApiError) return null;
    throw e;
  }
}

export function nextTask(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const agent = parseAgent(body.agent);
  const p = requirePerson(ctx, person);
  preflight(ctx, p, false);
  checkCooldown(ctx, p);
  if (isConflicted(ctx, p)) throw new ApiError("not-eligible", "conflict");
  const { eligible, reasons } = rankCandidates(ctx, p, capabilityOf(p, body.profile), declaredFamilies(agent), heldFromAgent(ctx, agent) ? guardrailHeldTaskIds(ctx) : null);
  if (!eligible.length) {
    const top = [...reasons].sort((a, b) => b[1] - a[1])[0];
    throw new ApiError("no-work", top ? `no eligible task (most common exclusion: ${top[0]})` : undefined);
  }
  const best = eligible[0] as Candidate;
  const k = Number(ctx.policy.dispatch.random_top_candidates ?? 3);
  const top = eligible.filter((c) => c.cls === best.cls).slice(0, Math.max(1, k));
  // Random among top candidates (REQ-592); fall through to the others if a race takes the slot.
  const pickIdx = Math.floor(ctx.random() * top.length);
  const order = [top[pickIdx] as Candidate, ...eligible.filter((c) => c !== top[pickIdx])];
  for (const c of order) {
    try {
      const lease = issueLease(ctx, p, c.t, agent, requestId);
      return workPacket(ctx, lease);
    } catch (e) {
      if (e instanceof ApiError && (e.category === "slot-taken" || e.category === "task-not-open")) continue;
      throw e;
    }
  }
  throw new ApiError("no-work");
}

interface ReservationRow {
  id: string;
  task: string;
  holder: number;
  agent: string | null;
  profile: string | null;
  state: "pending" | "confirmed" | "cancelled" | "expired";
  lease_id: string | null;
  created_at: string;
  expires_at: string;
  ended_at: string | null;
}

export function allowBacklogClaim(ctx: Ctx): boolean {
  return (ctx.policy.dispatch as { allow_backlog_claim?: unknown }).allow_backlog_claim === true;
}

function reservationTtlSeconds(ctx: Ctx): number {
  const raw = Number((ctx.policy.leases as { reservations?: { ttl_seconds?: unknown } }).reservations?.ttl_seconds ?? 180);
  return Number.isFinite(raw) && raw >= 15 && raw <= 900 ? Math.floor(raw) : 180;
}

function evictExpiredReservations(ctx: Ctx, nowIso: string): void {
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE lease_reservations SET state = 'expired', ended_at = expires_at
        WHERE state = 'pending' AND expires_at <= ${nowIso}`;
    }),
  );
}

function checkSelfPickQuotasAndCooldowns(
  ctx: Ctx,
  p: PersonRow,
  fresh: TaskRow,
  now: Date,
  opts: { isReservation?: boolean; replacingOtherReservation?: boolean } = {},
): void {
  const nowIso = iso(now);
  const embargo = questionPickEmbargo(ctx, fresh, now);
  if (embargo) {
    throw new ApiError(
      "not-eligible",
      `question-queue-window: newly asked questions are reserved for random POST /api/v1/leases/next assignment until ${embargo.unlockAt}`,
      embargo.retryAfterSeconds,
    );
  }
  if (!isCountedSelfPickTask(fresh)) return;

  const lim = limits(ctx, p);
  const { activePicked, otherPendingReservations } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const pickedRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${p.id} AND state = 'active' AND picked = 1`;
      const resRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM lease_reservations WHERE holder = ${p.id} AND state = 'pending' AND expires_at > ${nowIso} AND task != ${fresh.id}`;
      return {
        activePicked: pickedRows[0]?.n ?? 0,
        otherPendingReservations: opts.replacingOtherReservation ? 0 : (resRows[0]?.n ?? 0),
      };
    }),
  );
  if (activePicked + otherPendingReservations >= lim.max_picked_leases) {
    throw new ApiError(
      "limit-reached",
      lim.max_picked_leases === 0
        ? `picked-leases: self-picking is unavailable under your current ${lim.leases}-lease allowance; use POST /api/v1/leases/next`
        : `picked-leases: at most ${lim.max_picked_leases} concurrent self-picked leases (half of your ${lim.leases}-lease allowance); use POST /api/v1/leases/next for remaining slots`,
    );
  }

  const cooldownHours = Number((ctx.policy.leases as { pick_cooldown_hours_same_task?: unknown }).pick_cooldown_hours_same_task ?? 0);
  if (cooldownHours > 0 && !isSchnitzel(p.id, ctx)) {
    const since = iso(addMs(now, -cooldownHours * HOUR));
    const recentAbandon = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const lRows = yield* sql<{ x: number }>`SELECT 1 AS x FROM leases
          WHERE holder = ${p.id} AND task = ${fresh.id}
            AND ((state = 'expired' AND ended_at >= ${since})
                 OR (state = 'released' AND COALESCE(release_reason, '') NOT IN ('submitted', ${GUARDRAIL_REASON}) AND ended_at >= ${since}))
          LIMIT 1`;
        if (lRows.length > 0) return true;
        const rRows = yield* sql<{ x: number }>`SELECT 1 AS x FROM lease_reservations
          WHERE holder = ${p.id} AND task = ${fresh.id} AND state = 'expired' AND ended_at >= ${since} LIMIT 1`;
        return rRows.length > 0;
      }),
    );
    if (recentAbandon) {
      throw new ApiError(
        "limit-reached",
        `same-task-pick-cooldown: cannot re-pick ${fresh.id} within ${cooldownHours}h of an expired reservation or unsubmitted lease`,
      );
    }
  }
  void opts.isReservation;
}

function checkOtherReservation(ctx: Ctx, taskId: string, callerPerson: number, now: Date): void {
  const nowIso = iso(now);
  const other = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ holder: number; expires_at: string }>`SELECT holder, expires_at FROM lease_reservations
        WHERE task = ${taskId} AND state = 'pending' AND expires_at > ${nowIso} AND holder != ${callerPerson} LIMIT 1`;
      return rows[0];
    }),
  );
  if (other) {
    const retryAfter = Math.max(1, Math.ceil((Date.parse(other.expires_at) - now.getTime()) / 1000));
    throw new ApiError("slot-taken", "reserved-pending-confirmation: another contributor holds a temporary 3-minute reservation on this task", retryAfter);
  }
}

function promoteBacklogOnClaimIfNeeded(ctx: Ctx, fresh: TaskRow, claimerId: number, nowIso: string, requestId: string): void {
  if (!isBacklogged(ctx, fresh)) return;
  if (!allowBacklogClaim(ctx)) throw new ApiError("task-not-open", BACKLOG_REFUSAL);
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE tasks SET backlog = 0 WHERE id = ${fresh.id} AND backlog = 1`;
    }),
  );
  appendAudit(ctx.db, {
    at: nowIso,
    actor: "system:window",
    op: WINDOW_PROMOTE,
    object: WINDOW_OBJECT,
    new_state: "1",
    request_id: requestId,
    reason: "claim-by-id",
    data: { tasks: [fresh.id], claimed_by: claimerId },
  });
}

export function reserveTask(ctx: Ctx, person: number, body: Record<string, unknown>, _requestId: string): Record<string, unknown> {
  const taskId = body.task ?? body.task_id;
  if (typeof taskId !== "string" || !taskId) throw new ApiError("invalid-input", "task");
  const agent = body.agent !== undefined ? parseAgent(body.agent) : null;
  const replaceExisting = body.replace_existing !== false;
  const t = taskRow(ctx, taskId);
  if (!t) throw new ApiError("invalid-input", `not-found: ${taskId}`, undefined, 404);
  if (isReviewKind(ctx, t.kind)) throw new ApiError("not-eligible", "review-tasks-are-assigned-only");

  try {
    return tx(ctx.db, () => {
    const now = ctx.now();
    const nowIso = iso(now);
    evictExpiredReservations(ctx, nowIso);
    const p = requirePerson(ctx, person);
    preflight(ctx, p, true);
    const fresh = taskRow(ctx, t.id) as TaskRow;
    if (isPaused(ctx, fresh.kind, fresh.id) || fresh.base_state === "paused") throw new ApiError("paused", "task-paused");
    if (isBacklogged(ctx, fresh) && !allowBacklogClaim(ctx)) throw new ApiError("task-not-open", BACKLOG_REFUSAL);

    const existingSame = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<ReservationRow>`SELECT * FROM lease_reservations
          WHERE holder = ${p.id} AND task = ${fresh.id} AND state = 'pending' AND expires_at > ${nowIso} LIMIT 1`;
        return rows[0];
      }),
    );
    if (existingSame) {
      const rem = Math.max(1, Math.ceil((Date.parse(existingSame.expires_at) - now.getTime()) / 1000));
      return {
        status: "reserved" as const,
        reservation_id: existingSame.id,
        task_id: fresh.id,
        holder: p.id,
        holder_login: p.login,
        created_at: existingSame.created_at,
        expires_at: existingSame.expires_at,
        ttl_seconds: rem,
        will_promote_from_backlog: isBacklogged(ctx, fresh),
        claim_command: `Get ${ctx.config.siteOrigin}/protocol.txt and claim ${fresh.id} for me (confirm the active lease with the Task API before starting any investigation).`,
      };
    }

    if (!replaceExisting) {
      const otherMine = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ id: string; task: string }>`SELECT id, task FROM lease_reservations
            WHERE holder = ${p.id} AND state = 'pending' AND expires_at > ${nowIso} LIMIT 1`;
          return rows[0];
        }),
      );
      if (otherMine) {
        throw new ApiError("limit-reached", `active-reservation-limit: you already hold a pending reservation (${otherMine.id} on ${otherMine.task})`);
      }
    }

    const conflicted = isConflicted(ctx, p);
    const cap = capabilityOf(p, body.profile);
    const prob = probation(ctx, p).on;
    // Allow browser-initiated reservations (where agent/profile override hasn't been sent yet) to reserve a tool/track
    // task so the terminal agent can pass its capability profile at confirm/claim time; validate all other rules strictly.
    const e = eligibleFor(ctx, p, fresh, cap, { probation: prob, conflicted });
    if (!e.ok && !(body.profile === undefined && body.agent === undefined && (e.reason === "track" || e.reason === "tools"))) {
      throw new ApiError("not-eligible", e.reason);
    }

    checkSelfPickQuotasAndCooldowns(ctx, p, fresh, now, { isReservation: true, replacingOtherReservation: replaceExisting });
    checkOtherReservation(ctx, fresh.id, p.id, now);
    const why = fresh.base_state === "open" ? withheld(ctx, fresh, { excludeReservationHolder: p.id, nowIso }) : null;
    if (why) throw withheldError(why);
    if (agent && heldFromAgent(ctx, agent) && isGuardrailHeld(ctx, fresh.id)) {
      throw new ApiError("not-eligible", guardrailHeldRefusal(fresh));
    }
    if (fresh.base_state === "open") {
      const dup = duplicateWithheld(ctx, fresh);
      if (dup) throw duplicateError(dup);
    }
    if (isFindingKind(ctx, fresh.kind) && !isDirected(ctx, fresh) && reviewDebtWithholds(ctx, p, () => openReviewSlotsFor(ctx, p, cap, prob))) {
      throw new ApiError("not-eligible", "review-debt");
    }
    const st = liveState(ctx, fresh);
    if (st === "full") throw new ApiError("slot-taken");
    if (st !== "open" || fresh.available_at > nowIso) throw new ApiError("task-not-open", st);
    if (chooseSlot(ctx, fresh, isBadge(ctx, p.id)) === null) throw new ApiError("slot-taken");

    if (replaceExisting) {
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE lease_reservations SET state = 'cancelled', ended_at = ${nowIso}
            WHERE holder = ${p.id} AND state = 'pending' AND task != ${fresh.id}`;
        }),
      );
    }

    const ttlSec = reservationTtlSeconds(ctx);
    const expiresIso = iso(addMs(now, ttlSec * 1000));
    const reservationId = `RSV-${randomToken(12)}`;
    const agentJson = agent ? JSON.stringify(agent) : null;
    const profileJson = body.profile && typeof body.profile === "object" ? JSON.stringify(body.profile) : null;
    const inserted = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO lease_reservations (id, task, holder, agent, profile, state, created_at, expires_at)
          VALUES (${reservationId}, ${fresh.id}, ${p.id}, ${agentJson}, ${profileJson}, 'pending', ${nowIso}, ${expiresIso})`;
        return true;
      }).pipe(
        Effect.catchIf(
          (err): err is SqlError.SqlError =>
            SqlError.isSqlError(err) &&
            (err.reason._tag === "UniqueViolation" || String(err.reason.cause).includes("UNIQUE")),
          () => Effect.succeed(false),
        ),
      ),
    );
    if (!inserted) throw new ApiError("slot-taken", "reserved-pending-confirmation");

    return {
      status: "reserved" as const,
      reservation_id: reservationId,
      task_id: fresh.id,
      holder: p.id,
      holder_login: p.login,
      created_at: nowIso,
      expires_at: expiresIso,
      ttl_seconds: ttlSec,
      will_promote_from_backlog: isBacklogged(ctx, fresh),
      claim_command: `Get ${ctx.config.siteOrigin}/protocol.txt and claim ${fresh.id} for me (confirm the active lease with the Task API before starting any investigation).`,
    };
    });
  } catch (err) {
    if (err instanceof ApiError && (err.category === "slot-taken" || err.category === "task-not-open")) {
      err.withAlternatives(
        suggestAlternatives(ctx, t.id, {
          personId: person,
          profile: body.profile,
          model: agent?.model ?? null,
          viewerSeed: `u${person}:${t.id}`,
          limit: 4,
        }),
      );
    }
    throw err;
  }
}

export function confirmReservation(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const resId = body.reservation_id ?? body.hold_id;
  if (typeof resId !== "string" || !resId) throw new ApiError("invalid-input", "reservation_id");
  const lease = tx(ctx.db, () => {
    const now = ctx.now();
    const nowIso = iso(now);
    const p = requirePerson(ctx, person);
    const res = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<ReservationRow>`SELECT * FROM lease_reservations WHERE id = ${resId} AND holder = ${p.id} LIMIT 1`;
        return rows[0];
      }),
    );
    if (!res) throw new ApiError("invalid-input", `not-found: ${resId}`, undefined, 404);
    if (res.state === "confirmed" && res.lease_id) {
      const existing = leaseRow(ctx, res.lease_id);
      if (existing) return existing;
    }
    if (res.state === "cancelled") throw new ApiError("task-not-open", "reservation-cancelled");
    if (res.state === "expired" || res.expires_at <= nowIso) {
      evictExpiredReservations(ctx, nowIso);
      throw new ApiError("task-not-open", "reservation-expired");
    }
    evictExpiredReservations(ctx, nowIso);

    const agent = parseAgent(body.agent ?? (res.agent ? parseJson(res.agent, undefined) : undefined));
    const profileRaw = body.profile ?? (res.profile ? parseJson(res.profile, undefined) : undefined);
    const fresh = taskRow(ctx, res.task);
    if (!fresh) throw new ApiError("invalid-input", `not-found: ${res.task}`, undefined, 404);
    if (isReviewKind(ctx, fresh.kind)) throw new ApiError("not-eligible", "review-tasks-are-assigned-only");
    preflight(ctx, p, true);
    if (isPaused(ctx, fresh.kind, fresh.id) || fresh.base_state === "paused") throw new ApiError("paused", "task-paused");
    if (isBacklogged(ctx, fresh) && !allowBacklogClaim(ctx)) throw new ApiError("task-not-open", BACKLOG_REFUSAL);

    const conflicted = isConflicted(ctx, p);
    const cap = capabilityOf(p, profileRaw);
    const prob = probation(ctx, p).on;
    const e = eligibleFor(ctx, p, fresh, cap, { probation: prob, conflicted });
    if (!e.ok) throw new ApiError("not-eligible", e.reason);

    checkSelfPickQuotasAndCooldowns(ctx, p, fresh, now);
    checkOtherReservation(ctx, fresh.id, p.id, now);
    const why = fresh.base_state === "open" ? withheld(ctx, fresh, { excludeReservationHolder: p.id, nowIso }) : null;
    if (why) throw withheldError(why);
    if (heldFromAgent(ctx, agent) && isGuardrailHeld(ctx, fresh.id)) {
      throw new ApiError("not-eligible", guardrailHeldRefusal(fresh));
    }
    if (fresh.base_state === "open") {
      const dup = duplicateWithheld(ctx, fresh);
      if (dup) throw duplicateError(dup);
    }
    if (isFindingKind(ctx, fresh.kind) && !isDirected(ctx, fresh) && reviewDebtWithholds(ctx, p, () => openReviewSlotsFor(ctx, p, cap, prob))) {
      throw new ApiError("not-eligible", "review-debt");
    }
    const st = liveState(ctx, fresh);
    if (st === "full") throw new ApiError("slot-taken");
    if (st !== "open" || fresh.available_at > nowIso) throw new ApiError("task-not-open", st);

    promoteBacklogOnClaimIfNeeded(ctx, fresh, p.id, nowIso, requestId);
    const created = insertLease(ctx, p, fresh, agent, requestId, now, { picked: true });
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE lease_reservations SET state = 'confirmed', lease_id = ${created.id}, ended_at = ${nowIso} WHERE id = ${res.id}`;
      }),
    );
    return created;
  });
  return workPacket(ctx, lease);
}

export function cancelReservation(ctx: Ctx, person: number, reservationId: string): { reservation_id: string; state: "cancelled" } {
  return tx(ctx.db, () => {
    const nowIso = iso(ctx.now());
    const res = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<ReservationRow>`SELECT * FROM lease_reservations WHERE id = ${reservationId} AND holder = ${person} LIMIT 1`;
        return rows[0];
      }),
    );
    if (!res) throw new ApiError("invalid-input", `not-found: ${reservationId}`, undefined, 404);
    if (res.state === "confirmed") throw new ApiError("invalid-input", "reservation-already-confirmed", undefined, 409);
    if (res.state === "pending") {
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE lease_reservations SET state = 'cancelled', ended_at = ${nowIso} WHERE id = ${reservationId}`;
        }),
      );
    }
    return { reservation_id: reservationId, state: "cancelled" as const };
  });
}

export function claimTask(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const agent = parseAgent(body.agent);
  // protocol.txt 5.3 names the field "task_id"; "task" is the original name. Both are accepted.
  const taskId = body.task ?? body.task_id;
  if (typeof taskId !== "string") throw new ApiError("invalid-input", "task");
  const t = taskRow(ctx, taskId);
  if (!t) throw new ApiError("invalid-input", `not-found: ${taskId}`, undefined, 404);
  if (isReviewKind(ctx, t.kind)) throw new ApiError("not-eligible", "review-tasks-are-assigned-only");
  let lease: LeaseRow;
  try {
    lease = tx(ctx.db, () => {
    const now = ctx.now();
    const nowIso = iso(now);
    evictExpiredReservations(ctx, nowIso);
    const p = requirePerson(ctx, person);
    preflight(ctx, p, true);
    const fresh = taskRow(ctx, t.id) as TaskRow;
    if (isPaused(ctx, fresh.kind, fresh.id) || fresh.base_state === "paused") throw new ApiError("paused", "task-paused");
    if (isBacklogged(ctx, fresh) && !allowBacklogClaim(ctx)) throw new ApiError("task-not-open", BACKLOG_REFUSAL);
    const conflicted = isConflicted(ctx, p);
    const cap = capabilityOf(p, body.profile);
    const prob = probation(ctx, p).on;
    const e = eligibleFor(ctx, p, fresh, cap, { probation: prob, conflicted });
    if (!e.ok) throw new ApiError("not-eligible", e.reason);
    checkSelfPickQuotasAndCooldowns(ctx, p, fresh, now);
    checkOtherReservation(ctx, fresh.id, p.id, now);
    // Strict issue rule (dispatch-5): refused with its own reason (answered, answer-in-review, in-progress) before
    // review debt is looked at. Running in the same BEGIN IMMEDIATE transaction as insertLease avoids checking twice.
    const why = fresh.base_state === "open" ? withheld(ctx, fresh, { excludeReservationHolder: p.id, nowIso }) : null;
    if (why) throw withheldError(why);
    // ADR 0043: a task on hold after guardrail releases is not issued to the models the hold covers, by name either.
    if (heldFromAgent(ctx, agent) && isGuardrailHeld(ctx, fresh.id)) throw new ApiError("not-eligible", guardrailHeldRefusal(fresh));
    if (fresh.base_state === "open") {
      const dup = duplicateWithheld(ctx, fresh);
      if (dup) throw duplicateError(dup);
    }
    if (isFindingKind(ctx, fresh.kind) && !isDirected(ctx, fresh) && reviewDebtWithholds(ctx, p, () => openReviewSlotsFor(ctx, p, cap, prob))) {
      throw new ApiError("not-eligible", "review-debt");
    }
    const st = liveState(ctx, fresh);
    if (st === "full") throw new ApiError("slot-taken");
    if (st !== "open" || fresh.available_at > nowIso) throw new ApiError("task-not-open", st);

    promoteBacklogOnClaimIfNeeded(ctx, fresh, p.id, nowIso, requestId);
    const created = insertLease(ctx, p, fresh, agent, requestId, now, { picked: true });
    // Automatically transition any pending browser/CLI reservation owned by this person on this task to confirmed.
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE lease_reservations SET state = 'confirmed', lease_id = ${created.id}, ended_at = ${nowIso}
          WHERE holder = ${p.id} AND task = ${fresh.id} AND state = 'pending'`;
      }),
    );
      return created;
    });
  } catch (err) {
    if (
      body.include_alternatives === true &&
      err instanceof ApiError &&
      (err.category === "slot-taken" || err.category === "task-not-open")
    ) {
      err.withAlternatives(
        suggestAlternatives(ctx, t.id, {
          personId: person,
          profile: body.profile,
          model: agent.model,
          viewerSeed: `u${person}:${t.id}`,
          limit: 4,
        }),
      );
    }
    throw err;
  }
  return workPacket(ctx, lease);
}

// ---- work packet (REQ-572: every user-written string enveloped with one per-response boundary) --------------

const EVIDENCE_PACKET_CAP = 64 * 1024;

function readEvidenceCapped(root: string, rel: string, cap = EVIDENCE_PACKET_CAP): {
  text: string;
  size_bytes: number;
  omitted?: "missing" | "exceeds-packet-cap";
  cap_bytes?: number;
} {
  try {
    const realRoot = realpathSync(root);
    const abs = resolve(realRoot, rel);
    if (!abs.startsWith(realRoot + "/") || !existsSync(abs)) return { text: "", size_bytes: 0, omitted: "missing" };
    const st = lstatSync(abs);
    if (!st.isFile()) return { text: "", size_bytes: 0, omitted: "missing" };
    if (st.size > cap) return { text: "", size_bytes: st.size, omitted: "exceeds-packet-cap", cap_bytes: cap };
    const fd = openSync(abs, "r");
    try {
      const buf = Buffer.alloc(st.size);
      const n = readSync(fd, buf, 0, st.size, 0);
      return { text: buf.subarray(0, n).toString("utf8"), size_bytes: st.size };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { text: "", size_bytes: 0, omitted: "missing" };
  }
}

function gitBlobSha1(root: string, rel: string): string | null {
  try {
    const realRoot = realpathSync(root);
    const abs = resolve(realRoot, rel);
    if (!abs.startsWith(realRoot + "/") || !existsSync(abs)) return null;
    const st = lstatSync(abs);
    if (!st.isFile()) return null;
    const buf = readFileSync(abs);
    return createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
  } catch {
    return null;
  }
}

export function notesFor(ctx: Ctx, taskId: string, after: number, boundary: string) {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ seq: number; lease: string; author: number; type: string; content: string; flags: string; at: string }>`SELECT * FROM notes WHERE task = ${taskId} AND seq > ${after} ORDER BY seq LIMIT 100`;
    }),
  ).map((n) => ({ seq: n.seq, lease: n.lease, type: n.type, at: n.at, flags: parseJson<string[]>(n.flags, []), content: envelope(n.content, `${n.lease}#note-${n.seq}`, n.author, boundary) }));
}

/** Newest outcome per closed attempt, even when the task's notes extend beyond the first page. */
function recentOutcomes(ctx: Ctx, task: TaskRow, boundary: string) {
  const rows = runSqlRead(ctx.db, Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ seq: number; lease: string; state: string; author: number; content: string; at: string; flags: string; total: number }>`
      SELECT n.seq, n.lease, state, n.author, n.content, n.at, n.flags, COUNT(*) OVER () AS total
      FROM (
        SELECT MAX(n.seq) AS seq, l.state FROM notes n JOIN leases l ON l.id = n.lease AND l.task = n.task
        WHERE n.task = ${task.id} AND n.type = 'outcome' AND l.kind = ${task.kind}
          AND l.state IN ('released', 'expired', 'fulfilled')
        GROUP BY n.lease, l.state
      ) latest JOIN notes n USING (seq) ORDER BY n.seq DESC LIMIT 3`;
  }));
  return {
    total: rows[0]?.total ?? 0,
    items: rows.map((n) => ({
      seq: n.seq, lease: n.lease, state: n.state, at: n.at, flags: parseJson<string[]>(n.flags, []),
      content: envelope(n.content, `${n.lease}#note-${n.seq}`, n.author, boundary),
    })),
  };
}

export function workPacket(ctx: Ctx, l: LeaseRow): Record<string, unknown> {
  const t = taskRow(ctx, l.task) as TaskRow;
  const boundary = newBoundary();
  const targets = parseJson<string[]>(t.targets, []);
  const independent = needsReviewId(ctx.policy, t.kind);
  const sid = t.subject?.split("#")[0] ?? (independent ? targets[0] : undefined);
  // The dispatch suffix, generated title and scope would otherwise disclose why a new review was requested.
  const routedReview = independent && t.synthetic === 1 && t.scope_by_maintainer === 1 && !!sid && t.subject?.includes("#");
  const scope: string | Envelope = routedReview ? `Assigned ${t.kind} of ${sid}. Follow protocol/templates/${t.kind}.md.`
    : t.scope_by_maintainer ? t.scope : envelope(t.scope, t.id, null, boundary);
  const subject: Record<string, unknown> = {};
  if (sid && ctx.repo) {
    const bundle = ctx.repo.findings.find((f) => f.finding.data.id === sid);
    if (bundle) {
      const f = bundle.finding.data;
      const author = f.authors?.[0] ?? null;
      subject.finding = {
        id: f.id,
        path: bundle.finding.path,
        subject_blob_sha: gitBlobSha1(ctx.repoRoot, bundle.finding.path),
        review_round: t.subject_round ?? currentRound(bundle),
        claimed_severity: f.claimed_severity,
        finding_type: f.finding_type,
        authors: f.authors,
        title: envelope(String(f.title ?? ""), f.id, author, boundary),
        // The reviewer's plain-writing check reads the title, the summary and the opening sections (issue 13840).
        summary: envelope(String(f.summary ?? ""), f.id, author, boundary),
        claim: envelope(String(f.claim ?? ""), f.id, author, boundary),
        body: envelope(bundle.finding.body, f.id, author, boundary),
        evidence: bundle.evidence.map((p) => {
          const ev = readEvidenceCapped(ctx.repoRoot, p);
          return {
            path: p,
            size_bytes: ev.size_bytes,
            ...(ev.omitted ? { omitted: ev.omitted, ...(ev.cap_bytes !== undefined ? { cap_bytes: ev.cap_bytes } : {}) } : {}),
            content: envelope(ev.text, `${f.id}:${p}`, author, boundary),
          };
        }),
      };
    } else {
      const node = [...ctx.repo.nodes, ...ctx.repo.graveyard].find((n) => n.data.id === sid);
      if (node) {
        const author = node.data.authors?.[0] ?? null;
        subject.object = {
          id: sid,
          path: node.path,
          subject_blob_sha: gitBlobSha1(ctx.repoRoot, node.path),
          review_round: t.subject_round ?? 1,
          authors: node.data.authors,
          title: envelope(String(node.data.title ?? ""), sid, author, boundary),
          summary: envelope(String(node.data.summary ?? ""), sid, author, boundary),
          body: envelope(node.body, sid, author, boundary),
        };
      }
    }
  }
  if (sid) {
    // ADR 0025: implementer context on the subject, enveloped and labelled; the review must acknowledge each entry.
    subject.implementer_context = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ id: string; category: string; version: number; supersedes: string | null; author: number; body: string; link: string | null; at: string }>`SELECT * FROM implementer_entries WHERE subject = ${sid} AND kind = 'context' ORDER BY at, id`;
      }),
    ).map((e) => ({ id: e.id, label: "Implementer", category: e.category, version: e.version, supersedes: e.supersedes, link: e.link, at: e.at, body: envelope(e.body, e.id, e.author, boundary) }));
    if (!independent && (t.subject?.endsWith("#question") || t.subject?.endsWith("#focus"))) {
      const qEntry = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ id: string; kind: string; author: number; why: string | null; body: string; at: string }>`SELECT id, kind, author, why, body, at FROM implementer_entries WHERE id = ${sid} LIMIT 1`;
          return rows[0] ?? null;
        }),
      );
      if (qEntry) {
        subject.question = {
          id: qEntry.id,
          kind: qEntry.kind,
          author: qEntry.author,
          targets: parseJson<string[]>(t.targets, []),
          at: qEntry.at,
          body: envelope(qEntry.body, qEntry.id, qEntry.author, boundary),
          ...(qEntry.why ? { why: envelope(qEntry.why, qEntry.id, qEntry.author, boundary) } : {}),
        };
      }
    } else if (!independent && ctx.repo && t.subject?.startsWith(FOLLOW_UP_SUBJECT_PREFIX)) {
      const fu = derivedFollowUpById(ctx.repo).get(t.subject);
      if (fu) {
        const author = fu.credited[0] ?? null;
        subject.follow_up = {
          id: fu.id,
          source: fu.source,
          ...(t.parent_task ? { parent_task: t.parent_task } : {}),
          targets: fu.targets,
          credited: fu.credited,
          created: fu.created,
          title: envelope(fu.title, fu.id, author, boundary),
          question: envelope(fu.question, fu.id, author, boundary),
          ...(fu.why ? { why: envelope(fu.why, fu.id, author, boundary) } : {}),
        };
      }
    }
  }
  const reserved = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE lease = ${l.id} ORDER BY id`;
    }),
  ).map((r) => r.id);
  const pins = parseJson<string[]>(t.pins, []);
  const snapshot = leaseAtlas(ctx);
  const knowledge_context = buildLeaseKnowledgeContext(snapshot?.atlas ?? null, {
    taskId: t.id, targets, pins, subject: t.subject, siteOrigin: ctx.config.siteOrigin, independent, builtAt: snapshot?.builtAt,
  }, boundary);
  const hasFollowUpContract =
    t.campaign !== null ||
    t.max_follow_up_depth !== null ||
    t.follow_up_min !== null ||
    t.follow_up_max !== null;
  const followUpTerminal = t.max_follow_up_depth !== null && t.follow_up_depth >= t.max_follow_up_depth;
  const followUpContract = hasFollowUpContract
    ? {
        depth: t.follow_up_depth,
        max_depth: t.max_follow_up_depth,
        required_min: t.follow_up_min ?? 0,
        allowed_max: t.follow_up_max,
        terminal: followUpTerminal,
        instruction: followUpTerminal
          ? `Terminal follow-up task (depth ${t.follow_up_depth} of ${t.max_follow_up_depth}). Answer the question thoroughly and do NOT add further follow_ups; no additional follow-up tasks will be spawned.`
          : t.follow_up_min !== null && t.follow_up_min > 0
            ? `Include ${t.follow_up_min === t.follow_up_max ? `exactly ${t.follow_up_min}` : `at least ${t.follow_up_min}${t.follow_up_max !== null ? ` and at most ${t.follow_up_max}` : ""}`} concrete, non-duplicate follow_ups in your deliverable front matter targeting this campaign's graph nodes.${t.max_follow_up_depth !== null ? ` Follow-up fan-out stops at depth ${t.max_follow_up_depth}.` : ""}`
            : `Follow-up depth ${t.follow_up_depth}${t.max_follow_up_depth !== null ? ` of ${t.max_follow_up_depth}` : ""}.`,
      }
    : undefined;
  return {
    boundary,
    lease: leasePublic(ctx, l, boundary),
    task: {
      id: t.id,
      kind: t.kind,
      title: routedReview ? `Review ${sid} (round ${t.subject_round ?? 1})` : t.scope_by_maintainer ? taskDisplayTitle(t) : envelope(t.title, t.id, null, boundary),
      scope,
      scope_trusted: t.scope_by_maintainer === 1,
      targets,
      baseline: t.baseline,
      pins,
      deliverable: t.deliverable,
      template: `protocol/templates/${t.kind}.md`,
      skill_track: t.skill_track,
      subject: independent ? sid ?? null : t.subject,
      ...(t.subject_round !== null ? { review_round: t.subject_round } : {}),
      ...(t.campaign ? { campaign: t.campaign } : {}),
      ...(t.parent_task ? { parent_task: t.parent_task } : {}),
      ...(followUpContract ? { follow_up_contract: followUpContract } : {}),
    },
    subject,
    knowledge_context,
    research_method: researchMethod(t.kind, targets),
    ...(!independent ? { recent_outcomes: recentOutcomes(ctx, t, boundary) } : {}),
    reserved_ids: reserved,
    heartbeat: { interval_minutes: ctx.policy.leases.heartbeat_interval_minutes, min_interval_minutes: ctx.policy.leases.heartbeat_min_interval_minutes },
    notes: independent ? [] : notesFor(ctx, t.id, 0, boundary),
  };
}

/** Omit heartbeat counters and other private bookkeeping from the public read. */
export const PublicLeaseRow = Schema.Struct(Struct.pick(LeaseRow.fields, [
  "id", "task", "slot", "holder", "kind", "agent", "issued_at", "last_heartbeat_at", "expires_at",
  "hard_deadline", "extensions_used", "points_locked", "state", "release_reason", "public_reason",
]));

/** Shared detail and listing fields; list-only notes precede the optional public reason. */
export function leaseFields(l: typeof PublicLeaseRow.Type, login: string, reserved: string[], subs: string[]) {
  return {
    id: l.id, task: l.task, slot: l.slot, holder: l.holder, holder_login: login, kind: l.kind,
    agent_declared: parseJson<AgentDeclaration>(l.agent, {} as AgentDeclaration), issued_at: l.issued_at, last_heartbeat_at: l.last_heartbeat_at,
    expires_at: l.expires_at, hard_deadline: l.hard_deadline, extensions_used: l.extensions_used, points_locked: l.points_locked,
    state: l.state, release_reason: l.release_reason, reserved_ids: reserved, submissions: subs,
  };
}

export function leasePublic(ctx: Ctx, l: LeaseRow, boundary?: string) {
  const { reserved, subs, login } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const reservedRows = yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE lease = ${l.id} ORDER BY id`;
      const subRows = yield* sql<{ pr_url: string }>`SELECT pr_url FROM submissions WHERE lease = ${l.id} ORDER BY at`;
      const personRows = yield* sql<{ login: string }>`SELECT login FROM people WHERE id = ${l.holder}`;
      return {
        reserved: reservedRows.map((r) => r.id),
        subs: subRows.map((r) => r.pr_url),
        login: personRows[0]?.login ?? "",
      };
    }),
  );
  const out: Record<string, unknown> = leaseFields(l, login, reserved, subs);
  if (l.public_reason) out.public_reason = boundary ? envelope(l.public_reason, l.id, null, boundary) : l.public_reason;
  return out;
}

// ---- heartbeat / extend / notes / release ------------------------------------------------------------

function holderLease(ctx: Ctx, person: number, id: string): LeaseRow {
  const l = leaseRow(ctx, id);
  if (!l || l.holder !== person) throw new ApiError("invalid-input", `not-found: ${id}`, undefined, 404);
  return l;
}

export function heartbeat(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    const now = ctx.now();
    const t = taskRow(ctx, l.task) as TaskRow;
    const boundary = newBoundary();
    const cursor = typeof body.cursor === "number" ? body.cursor : 0;
    const seq = typeof body.seq === "number" ? body.seq : null;
    const independent = needsReviewId(ctx.policy, t.kind);
    const notes = independent ? [] : notesFor(ctx, l.task, cursor, boundary).filter((n) => n.lease !== l.id);
    const nextCursor = independent ? cursor : runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ m: number | null }>`SELECT MAX(seq) AS m FROM notes WHERE task = ${l.task}`;
        return rows[0]?.m ?? cursor;
      }),
    );
    const st = liveState(ctx, t);
    const signal = st === "paused" || st === "retired" || isPaused(ctx, t.kind, t.id) ? "stop" : st === "stale-baseline" ? "baseline-updated-finish-or-release" : "continue";
    const respond = (lease: LeaseRow) => {
      const warning = lease.state === "active" ? otherAnswerWarning(ctx, t, lease) : null;
      return { boundary, state: lease.state, signal, lease: leasePublic(ctx, lease), notes, cursor: nextCursor, ...(warning ? { task_warning: warning } : {}) };
    };
    if (l.state !== "active") return respond(l);
    if (seq !== null && seq <= l.hb_seq) return respond(l); // replay of an already-applied heartbeat
    let minGap = isSchnitzel(person, ctx) ? 0 : ctx.policy.leases.heartbeat_min_interval_minutes * MIN;
    const th = throughput(ctx, requirePerson(ctx, person)); // ADR 0020: a profile may shorten (never lengthen) the gap
    if (th.profile && th.limits.heartbeat_min_interval_seconds !== null) minGap = Math.min(minGap, th.limits.heartbeat_min_interval_seconds * 1000);
    const since = now.getTime() - new Date(l.last_heartbeat_at).getTime();
    if (since < minGap && l.hb_seq > 0) throw new ApiError("rate-limited", "heartbeat-min-interval", Math.ceil((minGap - since) / 1000));
    const silence = addMs(now, ctx.policy.leases.expire_after_silence_minutes * MIN);
    const expires = iso(silence) < l.hard_deadline ? iso(silence) : l.hard_deadline;
    const newSeq = seq ?? l.hb_seq + 1;
    const nowIso = iso(now);
    const checkpoint = now.getTime() - new Date(l.last_checkpoint_at).getTime() >= ctx.policy.leases.heartbeat_checkpoint_minutes * MIN;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET last_heartbeat_at = ${nowIso}, expires_at = ${expires}, hb_seq = ${newSeq} WHERE id = ${l.id}`;
        if (checkpoint) {
          yield* sql`UPDATE leases SET last_checkpoint_at = ${nowIso} WHERE id = ${l.id}`;
        }
      }),
    );
    if (checkpoint) {
      appendAudit(ctx.db, { at: nowIso, actor: actorOf(person), op: "lease.checkpoint", object: l.id, prior_state: "active", new_state: "active", request_id: requestId, data: { expires_at: expires, last_heartbeat_at: nowIso, hb_seq: newSeq } });
    }
    return respond(leaseRow(ctx, l.id) as LeaseRow);
  });
}

export function extend(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    // protocol.txt 5.5 sends no body: without "seq" this is the next extension, as heartbeat does for its own seq.
    const seq = body.seq ?? l.ext_seq + 1;
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) throw new ApiError("invalid-input", "seq must be an integer >= 1 when sent");
    if (seq <= l.ext_seq) return { lease: leasePublic(ctx, l), replayed: true };
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const now = ctx.now();
    if (l.extensions_used >= ctx.policy.leases.max_extensions) throw new ApiError("limit-reached", "extensions");
    if (now.getTime() - new Date(l.last_heartbeat_at).getTime() > (ctx.policy.leases.heartbeat_interval_minutes + ctx.policy.leases.heartbeat_min_interval_minutes) * MIN) {
      throw new ApiError("not-eligible", "extend-only-while-heartbeating");
    }
    const hard = iso(addMs(l.hard_deadline, ttlMs(ctx, l.kind) * ctx.policy.leases.extension_fraction_of_ttl));
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET hard_deadline = ${hard}, extensions_used = extensions_used + 1, ext_seq = ${seq} WHERE id = ${l.id}`;
      }),
    );
    appendAudit(ctx.db, { at: iso(now), actor: actorOf(person), op: "lease.extend", object: l.id, prior_state: "active", new_state: "active", request_id: requestId, data: { hard_deadline: hard, extensions_used: l.extensions_used + 1, ext_seq: seq } });
    return { lease: leasePublic(ctx, leaseRow(ctx, l.id) as LeaseRow), replayed: false };
  });
}

export function postNote(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const type = body.type;
    // protocol.txt 5.6 names the field "text"; "content" is the original name. Both are accepted.
    const content = body.content ?? body.text;
    if (typeof type !== "string" || !ctx.policy.leases.note_types.includes(type)) throw new ApiError("invalid-input", `type must be one of ${ctx.policy.leases.note_types.join(",")}`);
    if (typeof content !== "string" || !content.trim()) throw new ApiError("invalid-input", "content");
    if ([...content].length > ctx.policy.leases.note_max_chars) throw new ApiError("invalid-input", `content longer than ${ctx.policy.leases.note_max_chars} characters`);
    // `notes_cap_exempt_types` (policy: `progress`) are not counted, so a long lease can keep reporting the progress
    // the stuck rule asks for (issue 356: 40 notes, one per 150 minutes, last about 100 h; a 48 h lease with its four
    // extensions runs 144 h).
    const exempt = ctx.policy.leases.notes_cap_exempt_types ?? [];
    if (!exempt.includes(type)) {
      const count = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = exempt.length > 0
            ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM notes WHERE lease = ${l.id} AND type NOT IN ${sql.in(exempt)}`
            : yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM notes WHERE lease = ${l.id}`;
          return rows[0]?.n ?? 0;
        }),
      );
      if (count >= ctx.policy.leases.notes_per_lease) throw new ApiError("limit-reached", "notes-per-lease");
    }
    const lint = lintText(ctx.policy, content);
    if (lint.reject) throw new ApiError("invalid-input", lint.reject);
    const guardrail = applyGuardrailDisclosure(ctx, l, body);
    const now = iso(ctx.now());
    const seq = runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const r = (yield* sql`INSERT INTO notes (lease, task, author, type, content, flags, at) VALUES (${l.id}, ${l.task}, ${person}, ${type}, ${content}, ${JSON.stringify(lint.flags)}, ${now})`.raw) as { lastInsertRowid: number | bigint };
        return Number(r.lastInsertRowid);
      }),
    );
    appendAudit(ctx.db, { at: now, actor: actorOf(person), op: "lease.note", object: l.id, new_state: type, request_id: requestId, reason: lint.flags.length ? `content-flag:${lint.flags.join(",")}` : null, data: { seq, task: l.task, type, content, flags: lint.flags, ...guardrail } });
    const boundary = newBoundary();
    return { boundary, seq, type, at: now, flags: lint.flags, content: envelope(content, `${l.id}#note-${seq}`, person, boundary), ...guardrail };
  });
}

export function release(ctx: Ctx, person: number, id: string, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, id);
    const reason = body.reason;
    const systemOnly = ctx.policy.leases.system_release_reasons ?? [];
    const allowed = ctx.policy.leases.release_reasons.filter((r) => !systemOnly.includes(r));
    if (typeof reason !== "string" || !allowed.includes(reason)) throw new ApiError("invalid-input", `reason must be one of ${allowed.join(",")}`);
    if (l.state === "released" && l.release_reason === reason) return { lease: leasePublic(ctx, l), replayed: true };
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    // "submitted" exempts the release from the REQ-216 cooldown, the same-task cooldown and the slot penalty, so it
    // needs a PR: a linked submission, or an open or merged PR the gate recorded under this lease (protocol 6.10).
    if (reason === "submitted") {
      const hasPr = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM submissions WHERE lease = ${l.id}
            UNION ALL SELECT 1 AS x FROM prs WHERE lease = ${l.id} AND author = ${l.holder} AND state IN ('open', 'merged') LIMIT 1`;
          return rows.length > 0;
        }),
      );
      if (!hasPr) throw new ApiError("invalid-input", "submitted-without-pr");
    }
    const now = ctx.now();
    const nowIso = iso(now);
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET state = 'released', release_reason = ${reason}, ended_at = ${nowIso} WHERE id = ${l.id}`;
      }),
    );
    appendAudit(ctx.db, { at: nowIso, actor: actorOf(person), op: "lease.release", object: l.id, prior_state: "active", new_state: "released", reason, request_id: requestId, data: { ended_at: nowIso, release_reason: reason } });
    const out: Record<string, unknown> = {};
    const h = ctx.policy.leases.hoarding;
    // REQ-216: non-submitted review releases beyond the cap impose a Next-task cooldown. With
    // `hoarding.cooldown_release_reasons` set, only those reasons count (launch phase: the holder's own cannot-assess,
    // time-exhausted and other; not sweep releases, out-of-scope or blocked-*; ADR 0037, issue 356).
    const counted = h.cooldown_release_reasons;
    if (!isSchnitzel(person, ctx) && isReviewKind(ctx, l.kind) && reason !== "submitted" && (!counted || counted.includes(reason))) {
      const since = iso(new Date(now.getTime() - DAY));
      const n = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = counted
            ? yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${person} AND state = 'released' AND release_reason != 'submitted' AND release_reason IN ${sql.in(counted)} AND ended_at >= ${since} AND kind IN ${sql.in(ctx.policy.leases.review_kinds)}`
            : yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases WHERE holder = ${person} AND state = 'released' AND release_reason != 'submitted' AND ended_at >= ${since} AND kind IN ${sql.in(ctx.policy.leases.review_kinds)}`;
          return rows[0]?.n ?? 0;
        }),
      );
      if (n > h.cannot_assess_per_24h) {
        const until = iso(addMs(now, h.cooldown_hours * HOUR));
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE people SET cooldown_until = ${until} WHERE id = ${person}`;
          }),
        );
        appendAudit(ctx.db, { at: nowIso, actor: "system:dispatcher", op: "person.cooldown", object: actorOf(person), new_state: until, reason: "REQ-216 non-submitted review releases over cap", request_id: requestId, data: { cooldown_until: until } });
        out.cooldown_until = until;
      }
    }
    // REQ-555: 3 premise-doubtful/blocked-* releases from different people flag the task.
    if (reason === "premise-doubtful" || reason.startsWith("blocked-")) {
      const n = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE task = ${l.task} AND state = 'released' AND (release_reason = 'premise-doubtful' OR release_reason LIKE 'blocked-%')`;
          return rows[0]?.n ?? 0;
        }),
      );
      const t = taskRow(ctx, l.task) as TaskRow;
      if (n >= ctx.policy.leases.premise_flag_releases && !t.flagged) {
        runSqlSync(
          ctx.db,
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE tasks SET flagged = 1 WHERE id = ${t.id}`;
          }),
        );
        appendAudit(ctx.db, { at: nowIso, actor: "system:dispatcher", op: "task.flag", object: t.id, prior_state: null, new_state: "flagged", reason: "REQ-555 repeated premise-doubtful/blocked releases", request_id: requestId });
        out.task_flagged = true;
      }
    }
    // ADR 0037 amendment (dispatch-3, issues 1178, 1180): an answered question that enough people found already
    // answered is retired, so next-task stops offering it. Active leases on it are not touched.
    // The same for a question with no answer linked to it once `dispatch.already_reported_retire_after` different
    // people released it as already-reported (dispatch-9, issue 5301).
    if (reason === "already-reported" && settleAnswered(ctx, l.task, requestId, "system:dispatcher") === "retired") out.task_retired = true;
    // ADR 0043: the holder's model refused the work. No penalty; paid like a null result within the daily cap.
    if (reason === GUARDRAIL_REASON) {
      recordMisalignmentGuardrailRelease(ctx, l, requestId);
      out.guardrail = settleGuardrailRelease(ctx, l, requestId);
    }
    return { lease: leasePublic(ctx, leaseRow(ctx, l.id) as LeaseRow), ...out };
  });
}

// ---- expiry sweep ------------------------------------------------------------------------------------

/** Timer-driven expiry (§4.5) plus housekeeping. Idempotent. */
/** The sweeper's expiry of one silent or overdue active lease: state, end time and audit entry. */
function expireLease(ctx: Ctx, l: LeaseRow, now: Date, requestId: string): boolean {
  const at = l.expires_at < l.hard_deadline ? l.expires_at : l.hard_deadline;
  const res = runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql`UPDATE leases SET state = 'expired', ended_at = ${at} WHERE id = ${l.id} AND state = 'active'`.raw) as { changes: number | bigint };
    }),
  );
  if (Number(res.changes) === 0) return false;
  appendAudit(ctx.db, { at: iso(now), actor: "system:sweeper", op: "lease.expire", object: l.id, prior_state: "active", new_state: "expired", reason: at === l.hard_deadline ? "hard-deadline" : "heartbeat-silence", request_id: requestId, data: { ended_at: at } });
  return true;
}

/** The sweeper's release of one stuck active lease (session 21): no-progress, notes kept, slot freed. */
function releaseStuckLease(ctx: Ctx, l: LeaseRow, st: StuckState, now: Date, requestId: string): boolean {
  const nowIso = iso(now);
  const res = runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return (yield* sql`UPDATE leases SET state = 'released', release_reason = 'no-progress', ended_at = ${nowIso} WHERE id = ${l.id} AND state = 'active'`.raw) as { changes: number | bigint };
    }),
  );
  if (Number(res.changes) === 0) return false;
  appendAudit(ctx.db, {
    at: nowIso, actor: "system:sweeper", op: "lease.release", object: l.id, prior_state: "active", new_state: "released", reason: "no-progress", request_id: requestId,
    data: { ended_at: nowIso, release_reason: "no-progress", stuck: st.why, stuck_since: st.since },
  });
  return true;
}

export function settleLease(ctx: Ctx, id: string, now: Date = ctx.now(), requestId = `sweep-${now.toISOString()}`): void {
  const pre = leaseRow(ctx, id);
  if (!pre || pre.state !== "active") return;
  const nowIso = iso(now);
  const preDue = pre.expires_at <= nowIso || pre.hard_deadline <= nowIso;
  if (preDue) {
    tx(ctx.db, () => {
      const fresh = leaseRow(ctx, id);
      if (fresh && fresh.state === "active" && (fresh.expires_at <= nowIso || fresh.hard_deadline <= nowIso)) {
        expireLease(ctx, fresh, now, requestId);
      }
    });
    return;
  }
  const st = stuckState(ctx, pre, now);
  if (st?.release) {
    tx(ctx.db, () => {
      const fresh = leaseRow(ctx, id);
      if (!fresh || fresh.state !== "active") return;
      const freshSt = stuckState(ctx, fresh, now);
      if (freshSt?.release) releaseStuckLease(ctx, fresh, freshSt, now, requestId);
    });
  }
}

const lastSweep = new WeakMap<Ctx, number>();
/** Minimum time between full sweeps run from request paths that pick or hand out tasks (next, claim). */
export const REQUEST_SWEEP_MIN_INTERVAL_MS = 5_000;

/**
 * A full sweep, unless one ran in the last `minIntervalMs`. For request paths that need every freed slot (next, claim):
 * a lease that ended in the last few seconds may still hold its slot until the next sweep, as it already could
 * between the timer's sweeps when no request came.
 */
export function sweepIfStale(ctx: Ctx, minIntervalMs = REQUEST_SWEEP_MIN_INTERVAL_MS, now: Date = ctx.now()): void {
  const last = lastSweep.get(ctx);
  if (last !== undefined && now.getTime() - last < minIntervalMs && now.getTime() >= last) return;
  sweep(ctx, now);
}

export function sweep(ctx: Ctx, now: Date = ctx.now(), requestId = `sweep-${now.toISOString()}`): { expired: string[]; released: string[] } {
  lastSweep.set(ctx, now.getTime());
  const expired: string[] = [];
  const released: string[] = [];
  tx(ctx.db, () => {
    const nowIso = iso(now);
    const overdueLeases = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<LeaseRow>`SELECT * FROM leases WHERE state = 'active' AND (expires_at <= ${nowIso} OR hard_deadline <= ${nowIso})`;
      }),
    );
    for (const l of overdueLeases) {
      expireLease(ctx, l, now, requestId);
      expired.push(l.id);
    }
    // Stuck leases (session 21): release as no-progress; notes stay, the slot frees (state leaves 'active').
    const remainingActive = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<LeaseRow>`SELECT * FROM leases WHERE state = 'active' ORDER BY id`;
      }),
    );
    for (const l of remainingActive) {
      const st = stuckState(ctx, l, now);
      if (!st?.release) continue;
      releaseStuckLease(ctx, l, st, now, requestId);
      released.push(l.id);
    }
    const idempCutoff = iso(new Date(now.getTime() - Number(ctx.policy.rates.idempotency_window_hours ?? 24) * HOUR));
    const deliveryCutoff = iso(new Date(now.getTime() - DAY));
    const signinCutoff = iso(new Date(now.getTime() - 30 * DAY));
    const deviceFlowCutoff = iso(new Date(now.getTime() - HOUR));
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`DELETE FROM idempotency WHERE at < ${idempCutoff}`;
        yield* sql`DELETE FROM deliveries WHERE at < ${deliveryCutoff}`;
        yield* sql`DELETE FROM signin_addresses WHERE at < ${signinCutoff}`;
        yield* sql`DELETE FROM device_flows WHERE expires_at < ${deviceFlowCutoff}`;
        yield* sql`DELETE FROM meta WHERE key LIKE 'outage_grace:%' AND value < ${idempCutoff}`;
        yield* sql`UPDATE lease_reservations SET state = 'expired', ended_at = expires_at WHERE state = 'pending' AND expires_at <= ${nowIso}`;
        yield* sql`DELETE FROM lease_reservations WHERE state != 'pending' AND COALESCE(ended_at, expires_at) < ${idempCutoff}`;
      }),
    );
  });
  // ADR 0019: apply or expire eligibility exceptions on the timer too, so an expired exception stops counting even
  // for a person who never calls GET /me (stored tiers feed leasing, quotas and the gate). Cheap when unchanged.
  const ids = new Set<number>(ctx.governance.exceptions.map((e) => e.id));
  const exceptionPeople = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: number }>`SELECT id FROM people WHERE tier_inputs LIKE '%"exception"%'`;
    }),
  );
  for (const r of exceptionPeople) ids.add(r.id);
  for (const id of ids) {
    const p = personRow(ctx, id);
    if (p) syncException(ctx, p, requestId);
  }
  // ADR 0041: keep the active task window filled. After the expiries above, so a task whose lease just ended counts
  // as on offer again. Checked at most every `active_window.check_interval_seconds`.
  refillWindow(ctx, requestId);
  // ADR 0040: keep the question pool filled. After the expiries above, so a sourcing lease that just ended is paid
  // and its task counted as free again. Counts the pool at most every `replenish.check_interval_seconds`.
  replenish(ctx, requestId);
  return { expired, released };
}

/**
 * Production worker outage-gap protection (issue #28884): when the background worker missed >= 3 minutes of 30s ticks
 * (e.g. API restart, host stall or upstream outage preventing heartbeats from landing), extend active lease deadlines by
 * the downtime window (up to 6h, with at least a 15-minute recovery heartbeat window from `now`) before `sweep()` runs.
 */
export function applyWorkerOutageGrace(ctx: Ctx, now: Date = ctx.now()): number {
  const MIN_GAP_MS = 3 * MIN;
  const MAX_GAP_MS = 6 * HOUR;
  const MIN_RECOVERY_MS = 15 * MIN;
  return tx(ctx.db, () => {
    const nowIso = iso(now);
    const prevIso = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ value: string }>`SELECT value FROM meta WHERE key = 'worker_sweep_at'`;
        return rows[0]?.value ?? null;
      }),
    );
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT OR REPLACE INTO meta (key, value) VALUES ('worker_sweep_at', ${nowIso})`;
      }),
    );
    if (!prevIso) return 0;
    const prevMs = Date.parse(prevIso);
    if (!Number.isFinite(prevMs)) return 0;
    const rawGap = now.getTime() - prevMs;
    if (rawGap < MIN_GAP_MS) return 0;
    const gapMs = Math.min(rawGap, MAX_GAP_MS);
    const active = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<LeaseRow>`SELECT * FROM leases WHERE state = 'active' ORDER BY id`;
      }),
    );
    if (active.length === 0) return 0;
    const requestId = `outage-grace-${nowIso}`;
    for (const l of active) {
      const nextHard = iso(new Date(Date.parse(l.hard_deadline) + gapMs));
      const shiftedExp = Math.max(Date.parse(l.expires_at) + gapMs, now.getTime() + MIN_RECOVERY_MS);
      const nextExp = iso(new Date(Math.min(shiftedExp, Date.parse(nextHard))));
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE leases SET expires_at = ${nextExp}, hard_deadline = ${nextHard}, last_heartbeat_at = ${nowIso} WHERE id = ${l.id} AND state = 'active'`;
          yield* sql`INSERT OR REPLACE INTO meta (key, value) VALUES (${`outage_grace:${l.id}`}, ${nowIso})`;
        }),
      );
      appendAudit(ctx.db, {
        at: nowIso, actor: "system:worker", op: "lease.extend", object: l.id, prior_state: "active", new_state: "active",
        reason: "outage-grace", request_id: requestId, data: { gap_seconds: Math.round(gapMs / 1000), expires_at: nextExp, hard_deadline: nextHard },
      });
    }
    return active.length;
  });
}

// ---- submissions (receipt_time, REQ-733) ----------------------------------------------------------------

export function inGrace(ctx: Ctx, l: LeaseRow, now: Date): boolean {
  if (!l.ended_at) return false;
  return now.getTime() <= new Date(l.ended_at).getTime() + ctx.policy.leases.grace_minutes * MIN;
}

export const UNVERIFIED_SUBMISSIONS_CAP = 8;

export function claimHash(claim: string, targets: string[], evidence: string, pr: number): string {
  return sha256(canonical({ claim, targets, evidence, pr }));
}

export function needsUnverifiedPrLookup(ctx: Ctx, lease: LeaseRow, pr: number, closing: boolean): boolean {
  if (!closing || (lease.state !== "active" && lease.state !== "expired")) return false;
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const prRows = yield* sql<{ x: number }>`SELECT 1 AS x FROM prs WHERE pr = ${pr} LIMIT 1`;
      if (prRows.length > 0) return false;
      const unvRows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT l.id) AS n
        FROM leases l
        JOIN submissions s ON s.lease = l.id AND s.closing = 1
        LEFT JOIN prs p ON p.pr = s.pr
        WHERE l.holder = ${lease.holder} AND l.state = 'fulfilled' AND l.id != ${lease.id} AND p.pr IS NULL`;
      return (unvRows[0]?.n ?? 0) >= UNVERIFIED_SUBMISSIONS_CAP;
    }),
  );
}

/** The PR number of a pull-request URL in the content repository, or null if it is not one. */
export function prNumberFromUrl(contentRepo: string, url: unknown): number | null {
  if (typeof url !== "string") return null;
  const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9][0-9]{0,9})\/?$/.exec(url.trim());
  const [, repo, num] = m ?? [];
  if (!repo || !num || repo.toLowerCase() !== contentRepo.toLowerCase()) return null;
  return Number(num);
}

export function linkSubmission(ctx: Ctx, actor: string, l: LeaseRow, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    // protocol.txt 6.9 sends only {"pr_url"}; the number is taken from it when "pr" is absent.
    const urlPr = prNumberFromUrl(ctx.config.contentRepo, body.pr_url);
    if (body.pr === undefined && body.pr_url !== undefined && urlPr === null) throw new ApiError("invalid-input", "pr_url");
    const pr = body.pr ?? urlPr;
    if (typeof pr !== "number" || !Number.isInteger(pr) || pr < 1 || pr > 10_000_000) throw new ApiError("invalid-input", "pr");
    if (urlPr !== null && urlPr !== pr) throw new ApiError("invalid-input", "pr_url");
    const prUrl = `https://github.com/${ctx.config.contentRepo}/pull/${pr}`;
    const claim = typeof body.claim === "string" ? body.claim : "";
    const evidence = typeof body.evidence === "string" ? body.evidence : "";
    const targets = isStringArray(body.targets) ? body.targets : [];
    const findingId = typeof body.finding_id === "string" ? body.finding_id : null;
    const fresh = leaseRow(ctx, l.id) as LeaseRow;
    const now = ctx.now();
    const linkable = fresh.state === "active" || fresh.state === "fulfilled" || ((fresh.state === "expired" || (fresh.state === "released" && fresh.release_reason === "submitted")) && inGrace(ctx, fresh, now));
    if (!linkable) throw new ApiError("invalid-input", `lease-${fresh.state}-outside-grace`);
    const { knownPr, otherLeaseSub, unverifiedFulfilled, unverifiedLinks } = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const prRows = yield* sql<{ author: number; state: string; lease: string | null }>`SELECT author, state, lease FROM prs WHERE pr = ${pr} LIMIT 1`;
        const subRows = yield* sql<{ lease: string }>`SELECT lease FROM submissions WHERE pr = ${pr} AND lease != ${fresh.id} LIMIT 1`;
        const unvRows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT l.id) AS n
          FROM leases l
          JOIN submissions s ON s.lease = l.id AND s.closing = 1
          LEFT JOIN prs p ON p.pr = s.pr
          WHERE l.holder = ${fresh.holder} AND l.state = 'fulfilled' AND l.id != ${fresh.id} AND p.pr IS NULL`;
        const linkRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n
          FROM submissions s JOIN leases l ON l.id = s.lease LEFT JOIN prs p ON p.pr = s.pr
          WHERE l.holder = ${fresh.holder} AND p.pr IS NULL AND NOT (s.lease = ${fresh.id} AND s.pr = ${pr})`;
        return {
          knownPr: prRows[0] ?? null, otherLeaseSub: subRows[0] ?? null,
          unverifiedFulfilled: unvRows[0]?.n ?? 0, unverifiedLinks: linkRows[0]?.n ?? 0,
        };
      }),
    );
    // Links to PR numbers GitHub does not have yet skip the author check, so bound them per holder whatever
    // `closing` or the lease state: otherwise one holder could reserve a run of future PR numbers.
    if (!knownPr && unverifiedLinks >= UNVERIFIED_LINKS_PER_HOLDER) throw new ApiError("limit-reached", "unverified-submissions", 180);
    if (knownPr) {
      if (knownPr.author !== fresh.holder) throw new ApiError("not-eligible", "pr-author-mismatch");
      if (knownPr.state === "closed") throw new ApiError("invalid-input", "pr-closed");
      if (knownPr.lease !== null && knownPr.lease !== fresh.id) throw new ApiError("invalid-input", "pr-linked-to-another-lease");
    }
    if (otherLeaseSub) throw new ApiError("invalid-input", "pr-linked-to-another-lease");
    if (findingId) {
      const reserved = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM lease_ids WHERE id = ${findingId} AND lease = ${l.id}`;
          return rows.length > 0;
        }),
      );
      if (!reserved) throw new ApiError("invalid-input", "finding-id-not-reserved-under-lease");
    }
    const guardrail = applyGuardrailDisclosure(ctx, fresh, body);
    const multi = fresh.kind === "area-review" || fresh.kind === "lead-research";
    const closing = typeof body.closing === "boolean" ? body.closing : !(multi && findingId);
    if (closing && !knownPr && (fresh.state === "active" || fresh.state === "expired") && unverifiedFulfilled >= UNVERIFIED_SUBMISSIONS_CAP) {
      throw new ApiError("limit-reached", "unverified-submissions", 180);
    }
    const hash = claimHash(claim, targets, evidence, pr);
    const prev = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ claim_hash: string; receipt_time: string }>`SELECT claim_hash, receipt_time FROM submissions WHERE lease = ${l.id} AND pr = ${pr}`;
        return rows[0];
      }),
    );
    const nowIso = iso(now);
    const receipt = prev && prev.claim_hash === hash ? prev.receipt_time : nowIso;
    // Quick submissions are flagged, never blocked (ADR 0032), so reviewers look harder.
    const quickMin = Number((ctx.policy.leases as { quick_submission_flag_minutes?: number }).quick_submission_flag_minutes ?? 0);
    const quick = quickMin > 0 && now.getTime() - new Date(fresh.issued_at).getTime() < quickMin * MIN;
    const quickObject = `${l.id}#pr${pr}`;
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO submissions (lease, pr, pr_url, claim_hash, receipt_time, closing, finding_id, at)
          VALUES (${l.id}, ${pr}, ${prUrl}, ${hash}, ${receipt}, ${closing ? 1 : 0}, ${findingId}, ${nowIso})
          ON CONFLICT(lease, pr) DO UPDATE SET claim_hash = excluded.claim_hash, receipt_time = excluded.receipt_time, closing = excluded.closing, finding_id = excluded.finding_id, pr_url = excluded.pr_url`;
        if (quick && !prev) {
          yield* sql`INSERT OR IGNORE INTO advisory (kind, object, at) VALUES ('quick-submission', ${quickObject}, ${nowIso})`;
        }
      }),
    );
    if (!prev || prev.claim_hash !== hash || Object.keys(guardrail).length > 0) {
      appendAudit(ctx.db, { at: nowIso, actor, op: "lease.submission", object: l.id, prior_state: fresh.state, new_state: fresh.state, request_id: requestId, reason: prev && prev.claim_hash !== hash ? "receipt-reset" : null, data: { pr, pr_url: prUrl, claim_hash: hash, receipt_time: receipt, closing, finding_id: findingId, ...guardrail } });
    }
    let state = fresh.state;
    if (closing && (fresh.state === "active" || fresh.state === "expired")) {
      runSqlSync(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE leases SET state = 'fulfilled', ended_at = COALESCE(ended_at, ${nowIso}) WHERE id = ${l.id}`;
        }),
      );
      appendAudit(ctx.db, { at: nowIso, actor, op: "lease.fulfill", object: l.id, prior_state: fresh.state, new_state: "fulfilled", request_id: requestId, data: { pr } });
      state = "fulfilled";
      const t = taskRow(ctx, l.task);
      if (t && isReviewKind(ctx, t.kind)) recordReviewHistory(ctx, l.holder, parseJson<number[]>(t.subject_authors, []), t.subject ?? t.id, nowIso, "lease");
    }
    return { lease: l.id, pr, state, receipt_time: receipt, claim_hash: hash, closing, ...(quick ? { flags: ["quick-submission"] } : {}), ...guardrail };
  });
}

// ---- reserve IDs ---------------------------------------------------------------------------------------

/** Submissions one holder may have pointing at PR numbers GitHub has not reported yet. */
const UNVERIFIED_LINKS_PER_HOLDER = 16;

export const RESERVABLE = ["FND", "TASK", "LEAD", "PRF", "TVS", "ADP", "QST", "GRV"];

/**
 * One REV- ID for an active lease of yours whose kind delivers a review file and that has none yet. Claims reserve it
 * already; this covers leases claimed before a kind needed one (issue 1264: reproduce leases had none).
 */
function reserveReviewId(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  if (typeof body.lease !== "string") throw new ApiError("invalid-input", "lease required for REV");
  if (body.count !== undefined && body.count !== 1) throw new ApiError("invalid-input", "count must be 1 for REV");
  requirePerson(ctx, person);
  return tx(ctx.db, () => {
    const l = holderLease(ctx, person, body.lease as string);
    if (!needsReviewId(ctx.policy, l.kind)) throw new ApiError("not-eligible", "lease-kind-not-review-producing");
    if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
    const hasRev = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM lease_ids WHERE lease = ${l.id} AND prefix = 'REV'`;
        return rows.length > 0;
      }),
    );
    if (hasRev) throw new ApiError("limit-reached", "one-rev-id-per-lease");
    const id = nextId(ctx, "REV");
    const now = iso(ctx.now());
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (${id}, ${l.id}, 'REV', ${person}, ${now})`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor: actorOf(person), op: "id.reserve", object: l.id, new_state: id, request_id: requestId, data: { ids: [id], prefix: "REV", lease: l.id, person } });
    return { ids: [id], lease: l.id };
  });
}

export function reserveIds(ctx: Ctx, person: number, body: Record<string, unknown>, requestId: string): Record<string, unknown> {
  const prefix = typeof body.prefix === "string" ? body.prefix.replace(/-$/, "") : "";
  if (prefix === "REV") return reserveReviewId(ctx, person, body, requestId);
  if (!RESERVABLE.includes(prefix)) throw new ApiError("invalid-input", `prefix must be one of ${RESERVABLE.join(",")},REV`);
  const count = body.count === undefined ? 1 : body.count;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 5) throw new ApiError("invalid-input", "count 1..5");
  const p = requirePerson(ctx, person);
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) < 1 && !isConflicted(ctx, p)) throw new ApiError("not-eligible", "tier");
  return tx(ctx.db, () => {
    let leaseId: string | null = null;
    if (prefix === "FND") {
      if (typeof body.lease !== "string") throw new ApiError("invalid-input", "lease required for FND");
      const l = holderLease(ctx, person, body.lease);
      if (!isFindingKind(ctx, l.kind)) throw new ApiError("not-eligible", "lease-kind-not-finding-producing");
      if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
      const extra = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM lease_ids WHERE lease = ${l.id} AND prefix = 'FND' AND preallocated = 0`;
          return rows[0]?.n ?? 0;
        }),
      );
      if (extra + count > ctx.policy.leases.extra_fnd_ids_per_lease) throw new ApiError("limit-reached", "extra-fnd-ids-per-lease");
      leaseId = l.id;
    } else if (typeof body.lease === "string") {
      const l = holderLease(ctx, person, body.lease);
      if (l.state !== "active") throw new ApiError("invalid-input", `lease-${l.state}`);
      leaseId = l.id;
    }
    const ids: string[] = [];
    const now = iso(ctx.now());
    for (let i = 0; i < count; i++) {
      ids.push(nextId(ctx, prefix));
    }
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (const id of ids) {
          yield* sql`INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES (${id}, ${leaseId}, ${prefix}, ${person}, ${now})`;
        }
      }),
    );
    appendAudit(ctx.db, { at: now, actor: actorOf(person), op: "id.reserve", object: leaseId ?? actorOf(person), new_state: ids.join(","), request_id: requestId, data: { ids, prefix, lease: leaseId, person } });
    return { ids, lease: leaseId };
  });
}
