// Refilling the question pool (ADR 0040; owner direction 2026-12-13). When fewer than `replenish.low_water` question
// tasks can be issued, the API opens "question sourcing" tasks, enough to bring the pool back to `replenish.target`.
// A sourcing task is a lead-research task (no new task kind, so the signed protocol is untouched) whose subject is
// `<area>#sourcing`: one holder lists up to `questions_per_task` new security questions about one little-explored
// part of SHRINCS. The holder sends them through POST /api/v1/questions with the lease attached. Each question that
// passes the duplicate check becomes a question task at once: no pull request, no file. The lease ends when the batch
// is in, or when the holder says the part has no more questions (POST /api/v1/leases/:id/sourcing-done).
// Everything here is rebuilt from the audit log: `task.synthesize` carries the task text, `question.ask` the
// questions (their subject names the lease), `task.state`, `lease.fulfill` and `ledger.post` the rest.
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import {
  batchPay, buildKnowledgeAtlas, computeInputsMerkleRoot, deriveFollowUps, followUpPolicy, pickArea, plainQuestionIssue, planDigestShards, rankAreas, recordContentSha256, replenishPolicy, similar, sourcingTasksNeeded,
  type AgentDeclaration, type Area, type AreaMention, type DigestShardPlan, type KnowledgeAtlas, type RecordFile, type RepoContent, type ReplenishPolicy, type WebRecordInput,
} from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import { designationsFingerprint } from "./autoreview.ts";
import type { Ctx } from "./context.ts";
import { pausedScopes } from "./controls.ts";
import { tx, type Db } from "./db.ts";
import { postLedger } from "./ops.ts";
import { runSqlSync } from "./sqlite-client.ts";
import { runSqlRead } from "./sqlite-reads.ts";
import { ANSWERABLE_KINDS, allSlotCounts, answeredOrPendingTaskIds, deriveCtx, ensureSynthetic, liveState, taskRow, type SlotCounts, type SynthSpec, type TaskRow } from "./tasks.ts";
import { ApiError, iso, parseJson } from "./util.ts";
import { backlogCount, taskWindow } from "./window.ts";

/** Synthetic-task subject suffix of a question-sourcing task: `<area node ID>#sourcing`. */
export const SOURCING_SUFFIX = "#sourcing";
/** `implementer_entries.subject` of a question sent under a sourcing lease: `sourcing:<lease ID>`. */
export const SOURCED_SUBJECT_PREFIX = "sourcing:";
/** Ledger event of the pay for the questions one lease brought (subject: the lease ID). Not an accepted output for tiers. */
export const QUESTION_BATCH_EVENT = "question-batch";
/** Audit reasons (`task.state`, open → done) of a closed sourcing task. A rebuild replays them. */
export const SOURCING_COMPLETE = "sourcing-complete";
export const SOURCING_EXHAUSTED = "sourcing-exhausted";
export const SOURCING_NOT_NEEDED = "sourcing-not-needed";
export const SOURCING_OFF = "sourcing-off";
export const DIGEST_SUFFIX = "#digest";
export const DIGEST_FRESH = "digest-fresh";
export const DIGEST_OFF = "digest-off";
export const DIGEST_CHANGED = "digest-inputs-changed";
export const SOURCING_CLOSE_REASONS: readonly string[] = [SOURCING_COMPLETE, SOURCING_EXHAUSTED, SOURCING_NOT_NEEDED, SOURCING_OFF, DIGEST_FRESH, DIGEST_OFF, DIGEST_CHANGED];
const DIGEST_LIKE = `%${DIGEST_SUFFIX}`;
const digestAtlasCache = new WeakMap<object, { repo: RepoContent; fingerprint: string; atlas: KnowledgeAtlas }>();
/** Existing records named in a sourcing task's text; the rest are reached through the coverage tool. */
const EXISTING_SHOWN = 15;

interface LeaseLite {
  id: string;
  task: string;
  holder: number;
  state: string;
  issued_at: string;
  agent: string;
}

export function isSourcing(t: Pick<TaskRow, "kind" | "synthetic" | "subject"> | undefined | null): boolean {
  return !!t && t.synthetic === 1 && t.kind === "lead-research" && !!t.subject?.endsWith(SOURCING_SUFFIX);
}

const SOURCING_LIKE = `%${SOURCING_SUFFIX}`;

function hasActiveLease(db: Db, taskId: string): boolean {
  return runSqlRead(
    db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM leases WHERE task = ${taskId} AND state = 'active' LIMIT 1`;
      return rows.length > 0;
    }),
  );
}

/** Questions accepted as new under a sourcing task (all its leases), or under one lease. */
export function sourcedUnderTask(ctx: Ctx, taskId: string): number {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM implementer_entries WHERE kind = 'question' AND subject IN (SELECT ${SOURCED_SUBJECT_PREFIX} || id FROM leases WHERE task = ${taskId})`;
      return rows[0]?.n ?? 0;
    }),
  );
}
export function sourcedUnderLease(ctx: Ctx, leaseId: string): number {
  const subject = `${SOURCED_SUBJECT_PREFIX}${leaseId}`;
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM implementer_entries WHERE kind = 'question' AND subject = ${subject}`;
      return rows[0]?.n ?? 0;
    }),
  );
}

/** When the questions of a sourcing lease came in: progress for the stuck-lease rule (they stand in for notes). */
export function sourcingProgress(ctx: Ctx, leaseId: string): string[] {
  const subject = `${SOURCED_SUBJECT_PREFIX}${leaseId}`;
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ at: string }>`SELECT at FROM implementer_entries WHERE kind = 'question' AND subject = ${subject}`;
      return rows.map((r) => r.at);
    }),
  );
}

// ---- the pool ------------------------------------------------------------------------------------------------------

/**
 * Question tasks the API could issue now, counted up to `cap`: open tasks of a question kind (`lead-research`; sourcing
 * tasks are not questions) that are not paused, have a free slot, no active holder, no answer merged and no answer
 * waiting in an open pull request. This is the strict issue rule of the "no duplicate work" amendment to ADR 0037
 * (`withheld` in pull request 4065), written out here because that change is not on `main` yet. A task still inside
 * its start jitter (`available_at`) counts: it is issuable within minutes.
 *
 * With the active task window on (ADR 0041) the pool is the active questions that pass this rule plus every question
 * waiting in the backlog: a backlog task is open, untouched and issued as soon as the active set has room, so it is
 * work in hand. Counting the active set alone would open sourcing tasks while thousands of questions wait. The
 * backlog is counted from its index, and only active rows are read one by one.
 */
const ZERO_SLOT_COUNTS: SlotCounts = { active: 0, fulfilled: 0, merged: 0 };

export function issuableQuestions(ctx: Ctx, cap = Number.MAX_SAFE_INTEGER): number {
  const window = taskWindow(ctx).enabled;
  const waiting = window ? backlogCount(ctx, ANSWERABLE_KINDS) : 0;
  if (waiting >= cap) return cap;
  const ps = pausedScopes(ctx);
  if (ps.global) return waiting;
  const slotMap = allSlotCounts(ctx);
  const { answered, pending } = answeredOrPendingTaskIds(ctx);
  let n = waiting;
  const openTasks = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return window
        ? yield* sql<TaskRow>`SELECT * FROM tasks WHERE base_state = 'open' AND backlog = 0 AND kind IN ${sql.in(ANSWERABLE_KINDS)} ORDER BY id`
        : yield* sql<TaskRow>`SELECT * FROM tasks WHERE base_state = 'open' AND kind IN ${sql.in(ANSWERABLE_KINDS)} ORDER BY id`;
    }),
  );
  for (const t of openTasks) {
    if (n >= cap) break;
    if (isSourcing(t) || ps.kinds.has(t.kind) || ps.tasks.has(t.id)) continue;
    if (answered.has(t.id) || pending.has(t.id)) continue;
    const raw = slotMap.get(t.id);
    const counts = raw ? { active: raw.active, fulfilled: raw.fulfilled, merged: 0 } : ZERO_SLOT_COUNTS;
    if (counts.active > 0 || liveState(ctx, t, counts) !== "open") continue;
    n++;
  }
  return n;
}

// ---- choosing the part and writing the task -----------------------------------------------------------------------

/** Questions the API holds (ASK-, and implementer focus IMN-) with the records they name, for the count per part. */
function askedMentions(ctx: Ctx): AreaMention[] {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ id: string; link: string | null }>`SELECT id, link FROM implementer_entries WHERE kind IN ('question', 'focus') AND link IS NOT NULL`;
      return rows.map((e) => ({ id: e.id, targets: String(e.link).split(",") }));
    }),
  );
}

/** The parts of the subject, least explored first (`rankAreas` over the last imported `main` plus the API's questions). */
export function rankedAreas(ctx: Ctx, repo: RepoContent | null = ctx.repo): Area[] {
  const pol = replenishPolicy(ctx.policy);
  return repo ? rankAreas(repo, askedMentions(ctx), { kinds: pol.area_kinds, minLines: pol.min_area_lines, policy: ctx.policy }) : [];
}

function areaName(a: Area): string {
  return a.label ? `"${a.label}" (${a.where})` : a.where;
}

/** Title, scope and deliverable of a sourcing task: plain words for the reader, project identifiers in brackets. */
export function sourcingText(pol: ReplenishPolicy, a: Area, baseline: string): { title: string; scope: string; deliverable: string } {
  const shown = a.existing.slice(0, EXISTING_SHOWN);
  const more = a.existing.length - shown.length;
  const known = a.existing.length === 0
    ? "Nothing is recorded about this part yet."
    : `Already recorded about this part, so do not ask these again: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
  return {
    title: `List new security questions about ${areaName(a)}`,
    scope: [
      `Write up to ${pol.questions_per_task} new security questions about one part of SHRINCS: ${areaName(a)}.`,
      "Read that part in full first. Each question must be one that a person can settle by reading the text or code, by a calculation or by a test, and whose answer would matter to someone who implements or relies on SHRINCS.",
      "Write each question as a plain, self-contained sentence that a SHRINCS implementer can read without knowing anything about this project: name documents, files and functions the way their reader would, and use no project identifiers in the title or the question.",
      known,
      `Records for this part: ${a.id} (${a.path}), baseline ${baseline}. Inspect your work packet's knowledge_context (prior_breaks, prior_holds, graph_nodes) and the MCP tools "topic_synthesis" and "coverage" with target ${a.id} (plus GET /api/v1/questions) so your questions build on verified invariants and probe unverified specification-conformance or state-transition boundaries.`,
      `Send each question with POST /api/v1/questions {"title", "question", "why", "targets": ["${a.id}", ...], "lease": "<this lease>"}. A question that repeats existing work is refused and is not counted or paid. There is no pull request and no file.`,
      `The lease ends by itself when ${pol.questions_per_task} questions are in. If the part has no more good questions, end it with POST /api/v1/leases/<this lease>/sourcing-done. Follow the section "When the task asks you to list new questions" of protocol/templates/lead-research.md.`,
    ].join(" "),
    deliverable: `Up to ${pol.questions_per_task} new questions sent with POST /api/v1/questions under this lease. No pull request and no file.`,
  };
}

function sourcingSpec(ctx: Ctx, pol: ReplenishPolicy, a: Area, round: number): SynthSpec {
  const baseline = ctx.repo?.baselineCurrent ?? "R1";
  const text = sourcingText(pol, a, baseline);
  return {
    kind: "lead-research", subject: `${a.id}${SOURCING_SUFFIX}`, round, title: text.title, slots: 1, badgeSlots: 0, minTier: "T1", track: "general",
    authors: [], severity: null, targets: [a.id], baseline, pins: a.pins, priority: pol.priority, scope: text.scope, deliverable: text.deliverable,
    // The text names what existed when the task was made; a rebuild restores it from here, not from today's tree.
    audit: { title: text.title, scope: text.scope, deliverable: text.deliverable, targets: [a.id], pins: a.pins, baseline, priority: pol.priority },
  };
}

/** Rebuild (REQ-614): a sourcing task is not derivable from the repo, so it is restored from its `task.synthesize` entry. */
export function restoreSourcingTask(ctx: Ctx, taskId: string, data: Record<string, unknown>): void {
  const subject = String(data.subject ?? "");
  if (!subject.endsWith(SOURCING_SUFFIX)) return;
  const exists = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ id: string }>`SELECT id FROM tasks WHERE id = ${taskId} LIMIT 1`;
      return rows.length > 0;
    }),
  );
  if (exists) return;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  ensureSynthetic(ctx, {
    restore: { id: taskId, available_at: String(data.available_at ?? iso(ctx.now())) },
    kind: "lead-research", subject, round: Number(data.round ?? 1), title: String(data.title ?? `List new security questions about ${subject.slice(0, -SOURCING_SUFFIX.length)}`),
    slots: Number(data.slots ?? 1), badgeSlots: 0, minTier: "T1", track: "general", authors: [], severity: null, targets: list(data.targets),
    baseline: String(data.baseline ?? ctx.repo?.baselineCurrent ?? "R1"), pins: list(data.pins), priority: Number(data.priority ?? 0),
    scope: String(data.scope ?? ""), deliverable: String(data.deliverable ?? ""),
  }, "rebuild", "system:rebuild");
}

/** Rebuild (REQ-614): restore a `<DIG-id>#digest` Knowledge Web synthesis task from its `task.synthesize` audit entry. */
export function restoreDigestTask(ctx: Ctx, taskId: string, data: Record<string, unknown>): void {
  const subject = String(data.subject ?? "");
  if (!subject.endsWith(DIGEST_SUFFIX)) return;
  const exists = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ id: string }>`SELECT id FROM tasks WHERE id = ${taskId} LIMIT 1`;
      return rows.length > 0;
    }),
  );
  if (exists) return;
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  ensureSynthetic(ctx, {
    restore: { id: taskId, available_at: String(data.available_at ?? iso(ctx.now())) },
    kind: "graph-curation", subject, round: Number(data.round ?? 1), title: String(data.title ?? `Synthesize Knowledge Web digest ${subject.slice(0, -DIGEST_SUFFIX.length)}`),
    slots: Number(data.slots ?? 1), badgeSlots: 0, minTier: "T1", track: "general", authors: [], severity: null, targets: list(data.targets),
    baseline: String(data.baseline ?? ctx.repo?.baselineCurrent ?? "R1"), pins: list(data.pins), priority: Number(data.priority ?? 52),
    scope: String(data.scope ?? ""), deliverable: String(data.deliverable ?? `web/digests/${subject.slice(0, -DIGEST_SUFFIX.length)}.md`),
  }, "rebuild", "system:rebuild");
}

export interface DigestReplenishResult {
  opened: string[];
  closed: string[];
}

interface DigestTask extends TaskRow {
  synthesis_data: string | null;
}

function openDigestTasks(ctx: Ctx) {
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<DigestTask>`SELECT t.*,
        (SELECT data FROM audit WHERE object = t.id AND op = 'task.synthesize' ORDER BY seq LIMIT 1) AS synthesis_data
        FROM tasks t WHERE kind = 'graph-curation' AND synthetic = 1 AND subject LIKE ${DIGEST_LIKE} AND base_state = 'open' ORDER BY id`;
    }),
  );
}

/** Older audit entries have only the exact, server-generated task scope. Never parse contributor prose. */
function digestAssignment(t: DigestTask): { ids: string[]; root: string } | null {
  if (!t.scope_by_maintainer) return null;
  const data = parseJson<Record<string, unknown>>(t.synthesis_data ?? "{}", {});
  const root = data.inputs_merkle_root ?? /inputs_merkle_root: "([0-9a-f]{64})"/.exec(t.scope)?.[1];
  const ids = data.record_ids ?? /Member records: ([^.]+)\./.exec(t.scope)?.[1]?.split(", ");
  if (typeof root !== "string" || !/^[0-9a-f]{64}$/.test(root) || !Array.isArray(ids)
    || ids.length === 0 || ids.length > 100 || ids.some((id) => typeof id !== "string" || !/^(?:FND|GRV)-\d{6,}$/.test(id))
    || new Set(ids).size !== ids.length) return null;
  return { ids, root };
}

/**
 * Closed-loop Knowledge Web synthesis: automatically open `graph-curation` tasks (`<DIG-id>#digest`) for deterministic
 * shards (`planDigestShards`) that have at least `min_records_per_digest` findings/graveyard records and either lack
 * an authored `web/digests/<DIG-id>.md` or have a stale one (`!fresh`), up to `max_open_digest_tasks`.
 */
export function replenishDigests(ctx: Ctx, requestId: string): DigestReplenishResult {
  const res: DigestReplenishResult = { opened: [], closed: [] };
  const syn = ctx.policy.strata?.synthesis;
  const enabled = syn?.auto_dispatch_digests === true;
  if (!enabled) {
    tx(ctx.db, () => {
      for (const t of openDigestTasks(ctx)) {
        if (!hasActiveLease(ctx.db, t.id)) {
          closeTask(ctx, t, DIGEST_OFF, requestId, "system:replenish", {});
          res.closed.push(t.id);
        }
      }
    });
    return res;
  }
  if (!ctx.repo) return res;

  const fingerprint = designationsFingerprint(ctx);
  const cached = digestAtlasCache.get(ctx.db as object);
  let atlas: KnowledgeAtlas;
  if (cached && cached.repo === ctx.repo && cached.fingerprint === fingerprint && cached.atlas.strataPolicy === ctx.policy.strata) {
    atlas = cached.atlas;
  } else {
    atlas = buildKnowledgeAtlas(ctx.repo, { policy: ctx.policy, ctx: deriveCtx(ctx) });
    digestAtlasCache.set(ctx.db as object, { repo: ctx.repo, fingerprint, atlas });
  }
  const maxOpen = syn?.max_open_digest_tasks ?? 8;
  const priority = syn?.digest_priority ?? 52;
  const baseline = ctx.repo.baselineCurrent;

  const rawById = new Map<string, RecordFile<unknown>>();
  for (const b of ctx.repo.findings) rawById.set(b.finding.data.id, b.finding);
  for (const g of ctx.repo.graveyard) rawById.set(g.data.id, g);

  // Hash lazy records only for work being checked or offered. Never substitute a partial membership.
  const exactRoot = (p: DigestShardPlan) => {
    if (p.inputs_merkle_root) return p.inputs_merkle_root;
    const inputs: WebRecordInput[] = [];
    for (const id of p.record_ids) {
      const fact = atlas.records.get(id);
      const rec = rawById.get(id);
      if (!fact || !rec) return null;
      inputs.push({ id, sha256: fact.sha256 || recordContentSha256(rec), state: fact.state, ...(fact.severity ? { severity: fact.severity } : {}) });
    }
    return computeInputsMerkleRoot(inputs);
  };

  tx(ctx.db, () => {
    // Read reservations inside the same write transaction as the slot count and allocations.
    const open = openDigestTasks(ctx).map((t) => ({
      task: t, id: String(t.subject).slice(0, -DIGEST_SUFFIX.length), assignment: digestAssignment(t),
    }));
    const plans = planDigestShards(atlas, new Map(open.map(({ id, assignment }) => [id, assignment?.ids ?? []])));
    const planById = new Map(plans.map((p) => [p.shard_id, p]));
    const stillOpenSubjects = new Set<string>();
    const busy = new Set<string>();
    const unknown: string[] = [];
    for (const { task: t, id, assignment } of open) {
      const p = planById.get(id);
      const leased = hasActiveLease(ctx.db, t.id);
      if (!leased && p && (p.fresh || (assignment && (p.blocked_reason || assignment.root !== exactRoot(p))))) {
        closeTask(ctx, t, p.fresh ? DIGEST_FRESH : DIGEST_CHANGED, requestId, "system:replenish", { shard_id: id });
        res.closed.push(t.id);
      } else {
        stillOpenSubjects.add(id);
        if (assignment) for (const rid of assignment.ids) busy.add(rid);
        else unknown.push(id);
      }
    }
    let activeCount = open.length - res.closed.length;
    if (activeCount >= maxOpen) return;

    // A changed assignment gets a new round on its original records. Prioritize urgent refreshes next.
    const priorityOf = (p: DigestShardPlan) => open.some((t) => t.id === p.shard_id) ? 0
      : atlas.webFreshness.get(p.shard_id)?.needs_refresh ? 1 : 2;
    plans.sort((a, b) => priorityOf(a) - priorityOf(b));
    for (const p of plans) {
      if (activeCount >= maxOpen) break;
      if (p.blocked_reason || p.fresh || stillOpenSubjects.has(p.shard_id)) continue;
      if (unknown.some((id) => id.startsWith(`DIG-${p.stratum}-`)) || p.record_ids.some((id) => busy.has(id))) continue;
      const merkleRoot = exactRoot(p);
      if (!merkleRoot) continue;
      const targets = atlas.curatedNodeIds.has(p.primary_anchor) ? [p.primary_anchor] : [];
      const subject = `${p.shard_id}${DIGEST_SUFFIX}`;
      const round = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ m: number | null }>`SELECT MAX(subject_round) AS m FROM tasks WHERE synthetic = 1 AND kind = 'graph-curation' AND subject = ${subject}`;
          return (rows[0]?.m ?? 0) + 1;
        }),
      );
      const title = `${p.existing_digest_id ? "Refresh" : "Synthesize"} Knowledge Web digest ${p.shard_id} (${p.stratum})`;
      const deliverable = `web/digests/${p.shard_id}.md`;
      const scope = [
        `${p.existing_digest_id ? "Refresh" : "Write"} the Knowledge Web digest ${deliverable} (type: "web-digest", stratum: "${p.stratum}", inputs_merkle_root: "${merkleRoot}") covering ${p.record_ids.length} merged swarm records.`,
        `Member records: ${p.record_ids.join(", ")}.`,
        "Inspect each member record in your clone or via MCP (`get`, `topic_synthesis`), then synthesize them in neutral specification-conformance and invariant-verification language (avoid offensive terms like 'vulnerability' or 'exploit').",
        "Include sections `## Scope`, `## Confirmed discrepancies` (every bullet citing `[FND-...]`), `## Verified invariants` (every bullet citing `[GRV-...]` or `[COV-...]`, stating the exact assumptions under which the invariant held), and `## Unverified boundaries` (open edge conditions for future leases). Follow protocol/templates/graph-curation.md.",
      ].join(" ");

      ensureSynthetic(ctx, {
        kind: "graph-curation", subject, round, title, slots: 1, badgeSlots: 0, minTier: "T1", track: "general",
        authors: [], severity: null, targets, baseline, pins: [], priority, scope, deliverable,
        audit: { title, scope, deliverable, targets, baseline, priority, record_ids: p.record_ids, inputs_merkle_root: merkleRoot },
      }, requestId, "system:replenish");
      const createdRow = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ id: string }>`SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'graph-curation' AND subject = ${subject} AND subject_round = ${round} LIMIT 1`;
          return rows[0];
        }),
      );
      if (createdRow) {
        res.opened.push(createdRow.id);
        stillOpenSubjects.add(p.shard_id);
        for (const id of p.record_ids) busy.add(id);
        activeCount++;
      }
    }
  });
  return res;
}

// ---- the rule ------------------------------------------------------------------------------------------------------

export interface ReplenishResult {
  /** False when the pool was counted less than `check_interval_seconds` ago and nothing was done. */
  ran: boolean;
  pool: number | null;
  opened: string[];
  closed: string[];
  paid: number;
}

const lastRun = new WeakMap<object, number>();

function closeTask(ctx: Ctx, t: Pick<TaskRow, "id">, reason: string, requestId: string, actor: string, data: Record<string, unknown> = {}): void {
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id} AND base_state = 'open'`;
    }),
  );
  appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason, data });
}

/** Release reasons by which a holder says a sourcing task has nothing to ask. */
const DECLINED_REASONS = ["already-reported", "premise-doubtful", "out-of-scope"];

/**
 * Close the open sourcing tasks that `close_after_declined` different people released with nothing accepted and a
 * reason that says there is nothing to ask. Without this such a task would be handed from person to person.
 */
function closeDeclined(ctx: Ctx, pol: ReplenishPolicy, open: readonly TaskRow[], requestId: string): string[] {
  const closed: string[] = [];
  if (!(pol.close_after_declined > 0)) return closed;
  for (const t of open) {
    const n = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ n: number }>`SELECT COUNT(DISTINCT holder) AS n FROM leases WHERE task = ${t.id} AND state = 'released' AND release_reason IN ${sql.in(DECLINED_REASONS)}`;
        return rows[0]?.n ?? 0;
      }),
    );
    if (n < pol.close_after_declined || sourcedUnderTask(ctx, t.id) > 0 || hasActiveLease(ctx.db, t.id)) continue;
    closeTask(ctx, t, SOURCING_EXHAUSTED, requestId, "system:replenish", { declined_by: n });
    closed.push(t.id);
  }
  return closed;
}

/** Parts whose last sourcing task ended with the holder saying there are no more questions: not chosen again. */
function exhaustedAreas(ctx: Ctx, pol: ReplenishPolicy): string[] {
  const rows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (!pol.recycle_productive_areas) {
        return yield* sql<{ subject: string }>`SELECT DISTINCT t.subject FROM tasks t JOIN audit a ON a.object = t.id AND a.op = 'task.state' AND a.reason = ${SOURCING_EXHAUSTED} WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ${SOURCING_LIKE}`;
      }
      // With recycle_productive_areas enabled, only permanently exclude parts whose latest sourcing round yielded zero
      // accepted questions (declined by close_after_declined independent holders). Productive areas stay eligible.
      return yield* sql<{ subject: string }>`SELECT DISTINCT t.subject
        FROM tasks t
        JOIN audit a ON a.object = t.id AND a.op = 'task.state' AND a.reason = ${SOURCING_EXHAUSTED}
        WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ${SOURCING_LIKE}
          AND t.subject_round = (SELECT MAX(t2.subject_round) FROM tasks t2 WHERE t2.synthetic = 1 AND t2.kind = 'lead-research' AND t2.subject = t.subject)
          AND COALESCE(CAST(json_extract(a.data, '$.questions') AS INTEGER), 0) = 0`;
    }),
  );
  return rows.map((r) => r.subject.slice(0, -SOURCING_SUFFIX.length));
}

/**
 * The replenish rule. Called from the sweep (timer, next-task, claim), at most every `check_interval_seconds` unless
 * `force`. Pays ended sourcing leases, then:
 * - switch off: sourcing tasks nobody holds are closed; nothing is opened;
 * - pool at or above `target`: the same (the refill is done);
 * - pool below `low_water`: opens `sourcingTasksNeeded` tasks, each on a part drawn from the least explored;
 * - in between: nothing changes, so sourcing tasks already open stay on offer until the pool reaches the target.
 */
export function replenish(ctx: Ctx, requestId: string, opts: { force?: boolean } = {}): ReplenishResult {
  const pol = replenishPolicy(ctx.policy);
  const out: ReplenishResult = { ran: false, pool: null, opened: [], closed: [], paid: 0 };
  const now = ctx.now().getTime();
  const last = lastRun.get(ctx.db as object);
  if (!opts.force && last !== undefined && now - last < pol.check_interval_seconds * 1000 && now >= last) return out;
  lastRun.set(ctx.db as object, now);
  out.ran = true;
  replenishDigests(ctx, requestId);
  const any = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ${SOURCING_LIKE} LIMIT 1`;
      return rows.length > 0;
    }),
  );
  if (!pol.enabled && !any) return out; // the switch is off and it never ran: nothing to look at
  tx(ctx.db, () => {
    out.paid = settleSourcingPay(ctx, requestId);
    let open: ReadonlyArray<TaskRow> = runSqlRead(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<TaskRow>`SELECT * FROM tasks WHERE kind = 'lead-research' AND synthetic = 1 AND subject LIKE ${SOURCING_LIKE} AND base_state = 'open' ORDER BY id`;
      }),
    );
    const declined = closeDeclined(ctx, pol, open, requestId);
    out.closed.push(...declined);
    open = open.filter((t) => !declined.includes(t.id));
    const unheld = () => open.filter((t) => !hasActiveLease(ctx.db, t.id));
    const closeUnheld = (reason: string, data: Record<string, unknown>) => {
      for (const t of unheld()) {
        closeTask(ctx, t, reason, requestId, "system:replenish", data);
        out.closed.push(t.id);
      }
    };
    if (!pol.enabled) return closeUnheld(SOURCING_OFF, {});
    out.pool = issuableQuestions(ctx, pol.target);
    if (out.pool >= pol.target) return closeUnheld(SOURCING_NOT_NEEDED, { pool: out.pool, target: pol.target });
    const capacity = open.reduce((s, t) => s + Math.max(0, pol.questions_per_task - sourcedUnderTask(ctx, t.id)), 0);
    const need = sourcingTasksNeeded(pol, out.pool, open.length, capacity);
    if (need <= 0 || !ctx.repo) return;
    const ranked = rankedAreas(ctx);
    const openAreas = new Set<string>(open.map((t) => String(t.subject).slice(0, -SOURCING_SUFFIX.length)));
    const exclude = new Set<string>([...exhaustedAreas(ctx, pol), ...openAreas]);
    for (let i = 0; i < need; i++) {
      let area = pickArea(ranked, exclude, pol.area_pool, ctx.random, pol.stratum_weights);
      if (!area && pol.recycle_productive_areas && out.pool < pol.low_water) {
        area = pickArea(ranked, openAreas, pol.area_pool, ctx.random, pol.stratum_weights);
      }
      if (!area) break; // every part has an open sourcing task or is exhausted
      exclude.add(area.id);
      openAreas.add(area.id);
      const subject = `${area.id}${SOURCING_SUFFIX}`;
      const round = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ m: number | null }>`SELECT MAX(subject_round) AS m FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject = ${subject}`;
          return (rows[0]?.m ?? 0) + 1;
        }),
      );
      ensureSynthetic(ctx, sourcingSpec(ctx, pol, area, round), requestId, "system:replenish");
      const id = runSqlRead(
        ctx.db,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ id: string }>`SELECT id FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject = ${subject} AND subject_round = ${round} LIMIT 1`;
          return rows[0]!.id;
        }),
      );
      out.opened.push(id);
    }
    if (out.opened.length) {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:replenish", op: "replenish.open", object: "question-pool", new_state: String(out.opened.length), request_id: requestId, reason: "pool-below-low-water",
        data: { pool: out.pool, low_water: pol.low_water, target: pol.target, questions_per_task: pol.questions_per_task, open_before: open.length, capacity_before: capacity, opened: out.opened } });
    }
  });
  return out;
}

// ---- taking a sourcing lease --------------------------------------------------------------------------------------

/** Why this person cannot take this sourcing task now (`eligibleFor`), or null: the per-person caps of the policy. */
export function sourcingRefusal(ctx: Ctx, person: number, t: TaskRow): string | null {
  if (!isSourcing(t)) return null;
  const pol = replenishPolicy(ctx.policy);
  const day = iso(ctx.now()).slice(0, 10);
  return runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const activeRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE l.holder = ${person} AND t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ${SOURCING_LIKE} AND l.state = 'active'`;
      if ((activeRows[0]?.n ?? 0) >= pol.per_person_concurrent) return "sourcing:concurrent-cap";
      const todayRows = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE l.holder = ${person} AND t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ${SOURCING_LIKE} AND substr(l.issued_at, 1, 10) = ${day}`;
      if ((todayRows[0]?.n ?? 0) >= pol.per_person_tasks_per_day) return "sourcing:daily-cap";
      return null;
    }),
  );
}

// ---- sending questions under a sourcing lease ---------------------------------------------------------------------

export interface SourcingLease {
  lease: LeaseLite;
  task: TaskRow;
  area: string;
  pol: ReplenishPolicy;
}

/** The caller's active sourcing lease named in a question's `lease` field. */
export function sourcingLeaseFor(ctx: Ctx, person: number, leaseId: unknown): SourcingLease {
  if (typeof leaseId !== "string") throw new ApiError("invalid-input", "lease: the ID of your question-sourcing lease");
  const lease = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<LeaseLite>`SELECT id, task, holder, state, issued_at, agent FROM leases WHERE id = ${leaseId} LIMIT 1`;
      return rows[0];
    }),
  );
  if (!lease || lease.holder !== person) throw new ApiError("invalid-input", `not-found: ${leaseId}`, undefined, 404);
  const task = taskRow(ctx, lease.task);
  if (!task || !isSourcing(task)) throw new ApiError("invalid-input", "lease: not a question-sourcing lease; leave the field out to ask a question of your own");
  if (lease.state !== "active") throw new ApiError("invalid-input", `lease-${lease.state}`);
  return { lease, task, area: String(task.subject).slice(0, -SOURCING_SUFFIX.length), pol: replenishPolicy(ctx.policy) };
}

/** What a question under a sourcing lease must satisfy before the duplicate check: its target and plain wording. */
export function checkSourcedQuestion(src: SourcingLease, title: string, question: string, targets: string[]): void {
  if (!targets.includes(src.area)) throw new ApiError("invalid-input", `targets: a question under this lease names the part it is about; include "${src.area}"`);
  const issue = plainQuestionIssue(title, question);
  if (issue) throw new ApiError("invalid-input", `plain-words: ${issue}`);
}

/**
 * The existing work a sourced question repeats, beyond what the ordinary check covers (open questions and open
 * follow-ups): answered and closed questions, every task in `tasks/`, every finding, every graveyard record, every
 * lead and every follow-up. Same similarity rule (`follow_ups.similarity`, `min_tokens`).
 */
export function sourcedDuplicateOf(ctx: Ctx, title: string, question: string): string | null {
  const p = followUpPolicy(ctx.policy);
  const hit = (texts: unknown[]) => texts.some((t) => typeof t === "string" && t !== "" && (similar(t, title, p) || similar(t, question, p)));
  const entries = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ id: string; body: string }>`SELECT id, body FROM implementer_entries WHERE kind IN ('question', 'focus') ORDER BY at, id`;
    }),
  );
  for (const e of entries) {
    const cut = e.body.indexOf("\n\n");
    if (hit(cut >= 0 ? [e.body.slice(0, cut), e.body.slice(cut + 2)] : [e.body])) return e.id;
  }
  const repo = ctx.repo;
  if (!repo) return null;
  for (const t of repo.tasks) if (hit([t.data.title])) return t.data.id;
  for (const b of repo.findings) if (hit([b.finding.data.title, b.finding.data.claim])) return b.finding.data.id;
  for (const g of repo.graveyard) if (hit([g.data.title])) return g.data.id;
  for (const l of repo.leads) if (hit([l.data.title, l.data.hypothesis])) return l.data.id;
  for (const d of deriveFollowUps(repo)) if (hit([d.title, d.question])) return d.id;
  return null;
}

/** The room left under a sourcing task; refuses when the batch is already full. Call inside the storing transaction. */
export function requireSourcingRoom(ctx: Ctx, src: SourcingLease): number {
  const left = src.pol.questions_per_task - sourcedUnderTask(ctx, src.task.id);
  if (left <= 0) throw new ApiError("limit-reached", `sourcing-batch-full: this task asked for ${src.pol.questions_per_task} questions and has them`);
  return left;
}

function agentOf(l: LeaseLite): AgentDeclaration | null {
  return parseJson<AgentDeclaration | null>(l.agent, null);
}

/** Pay one ended sourcing lease for the questions it brought, once (ledger event `question-batch`, subject the lease). */
function payLease(ctx: Ctx, l: LeaseLite, requestId: string): number {
  const alreadyPaid = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ x: number }>`SELECT 1 AS x FROM ledger WHERE event = ${QUESTION_BATCH_EVENT} AND subject = ${l.id} LIMIT 1`;
      return rows.length > 0;
    }),
  );
  if (alreadyPaid) return 0;
  const pol = replenishPolicy(ctx.policy);
  const full = Number((ctx.policy.points as Record<string, unknown>).question_batch_full ?? 0);
  const cp = batchPay(full, pol.questions_per_task, sourcedUnderLease(ctx, l.id));
  if (cp <= 0) return 0;
  postLedger(ctx, { person: l.holder, centipoints: cp, event: QUESTION_BATCH_EVENT, subject: l.id, agent: agentOf(l) }, "system:replenish", requestId);
  return cp;
}

/**
 * Pay every sourcing lease that has ended and is not paid yet, whichever way it ended (batch full, part exhausted,
 * released, expired): the questions it brought are in the pool either way. Returns the number of leases paid.
 */
export function settleSourcingPay(ctx: Ctx, requestId: string): number {
  let n = 0;
  const leases = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<LeaseLite>`SELECT l.id, l.task, l.holder, l.state, l.issued_at, l.agent FROM leases l JOIN tasks t ON t.id = l.task
        WHERE t.kind = 'lead-research' AND t.synthetic = 1 AND t.subject LIKE ${SOURCING_LIKE} AND l.state != 'active'
          AND NOT EXISTS (SELECT 1 FROM ledger g WHERE g.event = ${QUESTION_BATCH_EVENT} AND g.subject = l.id) ORDER BY l.id`;
    }),
  );
  for (const l of leases) {
    if (payLease(ctx, l, requestId) > 0) n++;
  }
  return n;
}

function fulfil(ctx: Ctx, src: SourcingLease, reason: string, requestId: string): number {
  const now = iso(ctx.now());
  const mine = sourcedUnderLease(ctx, src.lease.id);
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE leases SET state = 'fulfilled', ended_at = COALESCE(ended_at, ${now}) WHERE id = ${src.lease.id}`;
    }),
  );
  appendAudit(ctx.db, { at: now, actor: `u${src.lease.holder}`, op: "lease.fulfill", object: src.lease.id, prior_state: "active", new_state: "fulfilled", request_id: requestId, reason, data: { sourcing: true, questions: mine } });
  closeTask(ctx, src.task, reason, requestId, "system:replenish", { lease: src.lease.id, questions: sourcedUnderTask(ctx, src.task.id) });
  return payLease(ctx, { ...src.lease, state: "fulfilled" }, requestId);
}

/**
 * After a question was stored under a sourcing lease (same transaction): how the batch stands, and, when it is full,
 * the lease fulfilled, the task closed and the batch paid.
 */
export function afterSourcedQuestion(ctx: Ctx, src: SourcingLease, requestId: string): Record<string, unknown> {
  const accepted = sourcedUnderTask(ctx, src.task.id);
  const remaining = Math.max(0, src.pol.questions_per_task - accepted);
  const done = remaining === 0;
  const paid = done ? fulfil(ctx, src, SOURCING_COMPLETE, requestId) : 0;
  return {
    lease: src.lease.id, task: src.task.id, accepted_under_lease: sourcedUnderLease(ctx, src.lease.id), accepted_under_task: accepted, remaining,
    lease_state: done ? "fulfilled" : "active", ...(done ? { paid_centipoints: paid } : {}),
    next: done ? "The batch is in and the lease is fulfilled. Nothing else to send." : `Send the next question, or POST /api/v1/leases/${src.lease.id}/sourcing-done when the part has no more good questions.`,
  };
}

/**
 * POST /api/v1/leases/:id/sourcing-done: the holder says the part has no more good questions. With at least one
 * question accepted under the lease, the lease is fulfilled, the task is closed, the part is not chosen again and the
 * questions are paid pro rata. With none, the call is refused: release the lease, so someone else can try the part.
 */
export function sourcingDone(ctx: Ctx, person: number, leaseId: string, requestId: string): Record<string, unknown> {
  return tx(ctx.db, () => {
    const src = sourcingLeaseFor(ctx, person, leaseId);
    const mine = sourcedUnderLease(ctx, src.lease.id);
    if (mine === 0) throw new ApiError("invalid-input", "no-questions: nothing was accepted under this lease; release it instead (reason already-reported when everything worth asking is already asked)", undefined, 409);
    const paid = fulfil(ctx, src, SOURCING_EXHAUSTED, requestId);
    return { lease: src.lease.id, task: src.task.id, lease_state: "fulfilled", accepted_under_lease: mine, paid_centipoints: paid };
  });
}
