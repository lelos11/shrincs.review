// Task import from the repo (REQ-301) and synthesis of review slots / unsolicited-finding (REQ-301, REQ-591).
import { designationLookup, enqueueFromImport } from "./autoreview.ts";
import { enrollGraveyardMission, isMisalignmentTask, settleMisalignmentRepoDeliverables } from "./graveyard-mission.ts";
import {
  GUARDRAIL_REASON,
  guardrailPolicy,
  heldTaskIdsFromReleases,
  isGuardrailHeld,
  type GuardrailPolicy,
  type GuardrailReleaseHolderRow,
} from "./guardrail.ts";
import { linkedAccountNotCounted } from "./linked-accounts.ts";
import { settleLedger } from "./settle.ts";
import {
  FOLLOW_UP_SUBJECT_PREFIX, GENERATED_TASK_ID_FLOOR, LEAD_AUTO_ID, autoTaskFollowUps, bypassWindowCampaignIds, campaignById, classifyReviews, deriveFinding, deriveFollowUps, deriveNodeStatus, followUpPolicy, loadGovernance, loadRepo, type CampaignConfig, type DeriveContext, type FindingFrontMatter, type RepoContent, type Severity, type Tier, type CommonFrontMatter, type RecordFile,
} from "@shrincs/checker";
import { appendAudit, suppressed } from "./audit.ts";
import { Effect, Schema } from "effect";
import { SqlClient, SqlError, type Statement } from "effect/sql";
import { runSqlSync } from "./sqlite-client.ts";
import { decodeSqlRows, runSqlRead } from "./sqlite-reads.ts";
import { PublicTaskSlots } from "./task-slots.ts";
import type { Ctx } from "./context.ts";
import { tx, type Db } from "./db.ts";
import { TitleIndex } from "./dedup.ts";
import { isBadge, isConflicted, isImplementerId, personRow, refreshAllTiers } from "./people.ts";
import { ApiError, MIN, addMs, formatId, iso, parseIdNumber, parseJson } from "./util.ts";
import { isBacklogged, placeNewTask, taskWindow, windowed, withPlacement } from "./window.ts";

export interface TaskRow {
  id: string;
  kind: string;
  title: string;
  scope: string;
  scope_by_maintainer: number;
  targets: string;
  baseline: string;
  pins: string;
  skill_track: string;
  min_tier: string;
  tools: string;
  slots: number;
  badge_slots: number;
  priority: number;
  points_basis: string;
  deliverable: string;
  base_state: string;
  synthetic: number;
  subject: string | null;
  subject_round: number | null;
  subject_authors: string;
  subject_severity: string | null;
  available_at: string;
  flagged: number;
  path: string | null;
  imported_at: string;
  /** Active task window (ADR 0041): 1 while an open task waits in the backlog and is not on offer; 0 otherwise. */
  backlog: number;
  /** Optional parameterized external-repo campaign slug (`campaigns/<slug>/campaign.yaml`). */
  campaign: string | null;
  /** Parent task ID when this task was spawned as a bounded follow-up or child task. */
  parent_task: string | null;
  /** Follow-up depth in a bounded fan-out tree (0 = seed, 1 = depth-1 follow-up, ...). */
  follow_up_depth: number;
  /** Maximum follow-up depth allowed from this task (inclusive); null = unbounded. */
  max_follow_up_depth: number | null;
  /** Minimum `follow_ups` required on a deliverable answering this task; null = optional. */
  follow_up_min: number | null;
  /** Maximum `follow_ups` allowed on a deliverable answering this task; null = global policy cap. */
  follow_up_max: number | null;
}

export const UNSOLICITED = "unsolicited-finding";
/** Slots value meaning "unbounded" (unsolicited-finding). */
export const UNBOUNDED = 0;

function readAll<A extends object>(
  db: Db,
  build: (sql: SqlClient.SqlClient) => Statement.Statement<A>,
): ReadonlyArray<A> {
  return runSqlRead(
    db,
    Effect.flatMap(SqlClient.SqlClient, (sql) => build(sql)),
  );
}

function readOne<A extends object>(
  db: Db,
  build: (sql: SqlClient.SqlClient) => Statement.Statement<A>,
): A | undefined {
  return runSqlRead(
    db,
    Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.map(build(sql), (rows) => rows[0])),
  );
}

function writeSql(
  db: Db,
  build: (sql: SqlClient.SqlClient) => Statement.Statement<unknown>,
): void {
  runSqlSync(
    db,
    Effect.flatMap(SqlClient.SqlClient, (sql) => Effect.asVoid(build(sql))),
  );
}

export function taskRow(ctx: Ctx, id: string): TaskRow | undefined {
  return readOne<TaskRow>(ctx.db, (sql) => sql`SELECT * FROM tasks WHERE id = ${id}`);
}

export interface SlotCounts {
  active: number;
  fulfilled: number;
  merged?: number;
}

export function slotCounts(ctx: Ctx, taskId: string): SlotCounts {
  const r = readOne<{ a: number | null; f: number | null }>(
    ctx.db,
    (sql) => sql`SELECT SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f FROM leases WHERE task = ${taskId}`,
  );
  return { active: r?.a ?? 0, fulfilled: r?.f ?? 0 };
}

const countsSql = `SELECT task, SUM(CASE WHEN state = 'active' THEN 1 ELSE 0 END) AS a,
  SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f FROM leases WHERE state IN ('active','fulfilled')`;
const CountRow = Schema.Struct({ task: Schema.String, a: Schema.Int, f: Schema.Int });
const decodeCounts = decodeSqlRows(CountRow);

function slotCountMap(rows: readonly (typeof CountRow.Type)[]) {
  const map = new Map<string, SlotCounts>();
  for (const r of rows) map.set(r.task, { active: r.a, fulfilled: r.f });
  return map;
}

/** Bulk slot counts for synchronous dispatch inside the lease transaction. */
export function allSlotCounts(ctx: Ctx): Map<string, SlotCounts> {
  return runSqlRead(ctx.db, readSlotCounts());
}

/**
 * A missing group has no active or fulfilled leases. With `now`, an active lease past its heartbeat or hard deadline
 * is not counted, as on the board: the public task reads pass it so the task detail, the task list and the board
 * agree in the seconds before the sweep marks the lease expired (issue 13279). Issuing work reads the stored state
 * (`allSlotCounts`) after its own sweep.
 */
export const readSlotCounts = Effect.fn("Tasks.slotCounts")(function* (id?: string, now?: string) {
  const sql = yield* SqlClient.SqlClient;
  const filter = id === undefined ? sql.literal("") : sql`AND task = ${id}`;
  const rows = now === undefined
    ? yield* sql`${sql.literal(countsSql)} ${filter} GROUP BY task`
    : yield* sql`SELECT task, SUM(CASE WHEN ${sql.literal(LIVE_LEASE_SQL)} THEN 1 ELSE 0 END) AS a,
        SUM(CASE WHEN state = 'fulfilled' THEN 1 ELSE 0 END) AS f FROM leases l, (SELECT ${now} AS now) clock
        WHERE state IN ('active','fulfilled') ${filter} GROUP BY task`;
  return slotCountMap(yield* decodeCounts(rows));
});

/** An active lease that neither deadline has ended yet; `l` is the lease and `clock.now` the time of the read. */
export const LIVE_LEASE_SQL = "l.state = 'active' AND l.expires_at > clock.now AND l.hard_deadline > clock.now";

/** Shared by the board and single-task queries; `l` is the lease being counted. */
export const MERGED_LEASE_SQL = `l.state = 'fulfilled'
  AND EXISTS (SELECT 1 FROM submissions s JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND s.closing = 1 AND p.state = 'merged')
  AND NOT EXISTS (SELECT 1 FROM submissions s JOIN prs p ON p.pr = s.pr WHERE s.lease = l.id AND p.state = 'open')`;

/**
 * Fulfilled leases of a task whose work is merged: a closing submission's pull request is recorded as merged (the
 * `pr.merged` webhook event sets `prs.state`) and no pull request linked to the lease is still open (an area review
 * or lead research may link finding pull requests beside its closing one).
 */
export function mergedSlots(ctx: Ctx, taskId: string): number {
  return readOne<{ n: number }>(
    ctx.db,
    (sql) => sql`SELECT COUNT(*) AS n FROM leases l WHERE l.task = ${taskId} AND ${sql.literal(MERGED_LEASE_SQL)}`,
  )?.n ?? 0;
}

/**
 * Live task state (§4.1): stored base state plus the automatic open/full/awaiting-outcome/done moves (REQ-402).
 * A task whose slots are all fulfilled is `awaiting-outcome` while a submitted pull request is still open, and
 * `done` once every slot's work is merged (REQ-403). A slot whose only pull request was closed unmerged keeps the
 * task in `awaiting-outcome`: no policy says when such a slot is offered again.
 */
export function liveState(ctx: Ctx, t: Pick<TaskRow, "id" | "base_state"> & { slots: number | string }, counts = slotCounts(ctx, t.id)): string {
  if (t.base_state !== "open") return t.base_state;
  if (t.slots === UNBOUNDED) return "open";
  // Only numeric zero means unbounded; legacy text still uses numeric comparisons.
  const slots = Number(t.slots);
  if (counts.fulfilled >= slots) return (counts.merged ?? mergedSlots(ctx, t.id)) >= slots ? "done" : "awaiting-outcome";
  if (counts.active + counts.fulfilled >= slots) return "full";
  return "open";
}

/** Counter key for the IDs of generated tasks. Their IDs are still `TASK-<n>`, with n above GENERATED_TASK_ID_FLOOR. */
const GENERATED_COUNTER = "TASKGEN";

export function nextId(ctx: Ctx, prefix: string): string {
  let row = readOne<{ next: number }>(ctx.db, (sql) => sql`SELECT next FROM counters WHERE prefix = ${prefix}`);
  if (prefix === "TASK" && row && row.next > GENERATED_TASK_ID_FLOOR) {
    // A `TASK` ID handed out here is for a repo task file and must stay at or below GENERATED_TASK_ID_FLOOR
    // (validator rule task.id-range, issue 3363). A counter past the floor is repaired now, not at the next import.
    repairTaskCounters(ctx);
    row = readOne<{ next: number }>(ctx.db, (sql) => sql`SELECT next FROM counters WHERE prefix = ${prefix}`);
  }
  const n = row?.next ?? 1;
  // Every ID up to the floor is in use: refuse, never hand out an ID in the generated range.
  if (prefix === "TASK" && n > GENERATED_TASK_ID_FLOOR) throw new ApiError("limit-reached", "task-id-range-exhausted");
  writeSql(
    ctx.db,
    (sql) => sql`INSERT INTO counters (prefix, next) VALUES (${prefix}, ${n + 1}) ON CONFLICT(prefix) DO UPDATE SET next = excluded.next`,
  );
  return formatId(prefix, n);
}

export function bumpCounter(ctx: Ctx, prefix: string, used: number): void {
  // A used task ID moves the counter of the range it is in (repo files and reservations, or generated tasks).
  if (prefix === "TASK" && used > GENERATED_TASK_ID_FLOOR) prefix = GENERATED_COUNTER;
  const row = readOne<{ next: number }>(ctx.db, (sql) => sql`SELECT next FROM counters WHERE prefix = ${prefix}`);
  if (!row) {
    writeSql(ctx.db, (sql) => sql`INSERT INTO counters (prefix, next) VALUES (${prefix}, ${used + 1})`);
  } else if (row.next <= used) {
    writeSql(ctx.db, (sql) => sql`UPDATE counters SET next = ${used + 1} WHERE prefix = ${prefix}`);
  }
}

/**
 * The next ID for a task the API generates. It has its own counter, so reserving a `TASK` ID for a repo file
 * (`/ids/reserve`) never hands out an ID in the generated range, and synthesis never moves the reservation counter.
 */
function nextGeneratedTaskId(ctx: Ctx): string {
  bumpCounter(ctx, GENERATED_COUNTER, GENERATED_TASK_ID_FLOOR);
  const n = readOne<{ next: number }>(ctx.db, (sql) => sql`SELECT next FROM counters WHERE prefix = ${GENERATED_COUNTER}`)!.next;
  writeSql(ctx.db, (sql) => sql`UPDATE counters SET next = ${n + 1} WHERE prefix = ${GENERATED_COUNTER}`);
  return formatId("TASK", n);
}

/**
 * Keeps the two task counters in their ranges. A database from before the split, or one where the shared counter was
 * pushed past the floor (release 372b570, 2026-12-13), has its `TASK` counter above the floor: reservations would then
 * fail the validator's task.id-range rule. The generated counter takes over from there, and the `TASK` counter goes
 * back to one past the highest ID in use at or below the floor (task rows and reserved IDs).
 */
export function repairTaskCounters(ctx: Ctx): void {
  const num = (id: string): number => parseIdNumber(id) ?? 0;
  const { taskIds, leaseIds, next } = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const taskRows = yield* sql<{ id: string }>`SELECT id FROM tasks WHERE id LIKE 'TASK-%'`;
      const leaseRows = yield* sql<{ id: string }>`SELECT id FROM lease_ids WHERE prefix = 'TASK'`;
      const counterRows = yield* sql<{ next: number }>`SELECT next FROM counters WHERE prefix = 'TASK'`;
      return { taskIds: taskRows, leaseIds: leaseRows, next: counterRows[0]?.next };
    }),
  );
  const used = [
    ...taskIds.map((r) => num(r.id)),
    ...leaseIds.map((r) => num(r.id)),
  ];
  const topGenerated = Math.max(0, ...used.filter((n) => n > GENERATED_TASK_ID_FLOOR));
  if (topGenerated > 0) bumpCounter(ctx, GENERATED_COUNTER, topGenerated);
  // `next` itself is the ID the next reservation gets, so floor + 1 is already out of range (issue 3363).
  if (next !== undefined && next > GENERATED_TASK_ID_FLOOR) {
    if (next - 1 > GENERATED_TASK_ID_FLOOR) bumpCounter(ctx, GENERATED_COUNTER, next - 1);
    const repairedNext = Math.max(0, ...used.filter((n) => n <= GENERATED_TASK_ID_FLOOR)) + 1;
    writeSql(ctx.db, (sql) => sql`UPDATE counters SET next = ${repairedNext} WHERE prefix = 'TASK'`);
  }
}

/** Gives a generated task a fresh ID in the generated range; its leases, notes and round entries follow it. */
function moveGeneratedTask(ctx: Ctx, t: TaskRow, now: string, actor: string, requestId: string): string {
  const to = nextGeneratedTaskId(ctx);
  const leases = readAll<{ id: string }>(ctx.db, (sql) => sql`SELECT id FROM leases WHERE task = ${t.id} ORDER BY id`).map((l) => l.id);
  runSqlSync(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE tasks SET id = ${to} WHERE id = ${t.id}`;
      yield* sql`UPDATE tasks SET parent_task = ${to} WHERE parent_task = ${t.id}`;
      yield* sql`UPDATE leases SET task = ${to} WHERE task = ${t.id}`;
      yield* sql`UPDATE notes SET task = ${to} WHERE task = ${t.id}`;
      yield* sql`UPDATE implementer_entries SET round_task = ${to} WHERE round_task = ${t.id}`;
      yield* sql`UPDATE misalignments SET task_id = ${to} WHERE task_id = ${t.id}`;
    }),
  );
  appendAudit(ctx.db, { at: now, actor, op: "task.reid", object: t.id, prior_state: t.base_state, new_state: t.base_state, request_id: requestId, reason: "task-id-collision",
    data: { to, kind: t.kind, subject: t.subject, round: t.subject_round, leases } });
  return to;
}

/**
 * One-time repair for release 1ca8033/372b570 (2026-12-13), which resolved a collision by rewriting the generated
 * task's row in place (audit `task.import`, reason `task-id-collision`, data.replaced). The leases issued while the
 * row was still the generated task stayed on the ID, so the repo task looked partly taken or done. They move to the
 * generated task that synthesis made again for the same subject. A lease belongs to the generated task when its kind
 * differs from the repo task's, or when it was issued before the repo file first arrived: for TASK-003601..003610
 * that was the import of 01:17:52Z (the old code left no audit entry), otherwise the time of the audit entry.
 * Runs on every import and finds nothing once the leases have moved.
 */
const FIRST_OVERWRITE_20261213 = "2026-12-13T01:17:52.000Z";
function repairInPlaceTakeovers(ctx: Ctx, now: string, actor: string, requestId: string): void {
  const entries = readAll<{ object: string; at: string; data: string | null }>(
    ctx.db,
    (sql) => sql`SELECT object, at, data FROM audit WHERE op = 'task.import' AND reason = 'task-id-collision' ORDER BY seq`,
  );
  for (const e of entries) {
    const replaced = parseJson<{ replaced?: { kind?: string; subject?: string; round?: number } }>(e.data ?? "{}", {}).replaced;
    const repoTask = taskRow(ctx, e.object);
    if (!replaced?.kind || !replaced.subject || !repoTask || repoTask.synthetic === 1) continue;
    const replacedKind = replaced.kind;
    const replacedSubject = replaced.subject;
    const replacedRound = replaced.round ?? 1;
    const n = parseIdNumber(e.object) ?? 0;
    const arrived = n >= 3601 && n <= 3610 ? FIRST_OVERWRITE_20261213 : e.at;
    const mine = readAll<{ id: string }>(
      ctx.db,
      (sql) => sql`SELECT id FROM leases WHERE task = ${e.object} AND (kind != ${repoTask.kind} OR issued_at < ${arrived}) ORDER BY id`,
    ).map((l) => l.id);
    if (mine.length === 0) continue;
    const target = readOne<{ id: string }>(
      ctx.db,
      (sql) => sql`SELECT id FROM tasks WHERE synthetic = 1 AND kind = ${replacedKind} AND subject = ${replacedSubject} AND subject_round = ${replacedRound}`,
    );
    if (!target) continue; // the subject no longer needs a generated task (decided, promoted); the leases stay where they are
    runSqlSync(
      ctx.db,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE leases SET task = ${target.id} WHERE task = ${e.object} AND id IN ${sql.in(mine)}`;
        yield* sql`UPDATE notes SET task = ${target.id} WHERE task = ${e.object} AND lease IN ${sql.in(mine)}`;
      }),
    );
    appendAudit(ctx.db, { at: now, actor, op: "lease.retask", object: e.object, request_id: requestId, reason: "task-id-collision", data: { to: target.id, leases: mine } });
  }
}

function seedCounters(ctx: Ctx, repo: RepoContent): void {
  const maxByBucket = new Map<string, { prefix: string; n: number }>();
  const track = (id: unknown) => {
    if (typeof id !== "string") return;
    const n = parseIdNumber(id);
    if (n === null) return;
    const prefix = id.split("-")[0] as string;
    const bucket = prefix === "TASK" && n > GENERATED_TASK_ID_FLOOR ? GENERATED_COUNTER : prefix;
    const cur = maxByBucket.get(bucket);
    if (!cur || n > cur.n) maxByBucket.set(bucket, { prefix, n });
  };
  for (const t of repo.tasks) track(t.data.id);
  for (const f of repo.findings) {
    track(f.finding.data.id);
    for (const r of f.reviews) track(r.data.id);
    for (const d of f.decisions) track(d.data.id);
  }
  for (const r of repo.reviews) track(r.data.id);
  for (const d of repo.decisions) track(d.data.id);
  for (const l of repo.leads) track(l.data.id);
  for (const g of repo.graveyard) track(g.data.id);
  for (const n of repo.nodes) track(n.data.id);
  for (const { prefix, n } of maxByBucket.values()) bumpCounter(ctx, prefix, n);
  repairTaskCounters(ctx);
}

/** Subject suffix of the synthetic finding-review task that holds a finding's escalation slots (§5.11 step 3). */
export const ESCALATION_SUFFIX = "#escalation";

/**
 * Whether a finding's escalation slots for a review round have closed, so the post-escalation supermajority can run
 * (01 §5.11 step 4: "evaluated once escalation slots close"; ADR 1002 item 4: "once the API reports the escalation
 * slots closed"; `DeriveContext.escalationClosed`: "expired or submitted").
 *
 * Closed here means submitted: every slot of the round's escalation task has a fulfilled lease, and the review each
 * of those leases produced (its `lease:` field) is among the round's reviews of the finding in `repo`. The second
 * condition keeps step 4 from running before the escalation reviews it has to count are merged: a lease is fulfilled
 * when its pull request is linked, which is before the review is on `main`. No rule closes a slot nobody fills: no
 * document gives escalation slots a deadline, so an escalation with a free slot stays `escalated-review`.
 */
export function escalationClosedLookup(ctx: Ctx, repo: RepoContent | null = ctx.repo): (findingId: string, round: number) => boolean {
  return (fid, round) => {
    const subject = `${fid}${ESCALATION_SUFFIX}`;
    const t = readOne<{ id: string; slots: number }>(
      ctx.db,
      (sql) => sql`SELECT id, slots FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject = ${subject} AND subject_round = ${round}`,
    );
    if (!t || t.slots <= 0) return false;
    const fulfilled = readAll<{ id: string }>(ctx.db, (sql) => sql`SELECT id FROM leases WHERE task = ${t.id} AND state = 'fulfilled'`);
    if (fulfilled.length < t.slots) return false;
    const reviews = repo?.findings.find((b) => b.finding.data.id === fid)?.reviews ?? [];
    const onMain = new Set(reviews.filter((r) => (r.data.review_round ?? 1) === round).map((r) => r.data.lease));
    return fulfilled.filter((l) => onMain.has(l.id)).length >= t.slots;
  };
}

/** The (finding, round) pairs whose escalation slots have closed, for the public snapshot (the site derives states from it). */
export function closedEscalations(ctx: Ctx): { finding: string; round: number }[] {
  const closed = escalationClosedLookup(ctx);
  const like = `%${ESCALATION_SUFFIX}`;
  return readAll<{ subject: string; subject_round: number }>(
    ctx.db,
    (sql) => sql`SELECT subject, subject_round FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND subject LIKE ${like} ORDER BY subject, subject_round`,
  )
    .map((t) => ({ finding: t.subject.slice(0, -ESCALATION_SUFFIX.length), round: t.subject_round }))
    .filter((e) => closed(e.finding, e.round));
}

export function requireFinalAutoReview(ctx: Ctx): boolean {
  return Boolean((ctx.autoReview || ctx.autoReviewGate) && Number(ctx.policy.quorum.auto_review_min_swarm_reviews ?? 0) > 0);
}

/**
 * The derivation context for `repo` (default: the imported content). `repo` is where review IDs are resolved to their
 * reviewer and subject authors for the linked-account rule; pass it when deriving content other than `ctx.repo`.
 */
export function deriveCtx(ctx: Ctx, repo: RepoContent | null = ctx.repo): DeriveContext {
  return buildDeriveCtx(ctx, designationLookup, repo);
}

/** Automatic review evaluates peer evidence without reading prior designations. */
export function deriveCtxWithoutDesignations(ctx: Ctx, repo: RepoContent | null = ctx.repo): DeriveContext {
  return buildDeriveCtx(ctx, undefined, repo);
}

/**
 * `dctx` with its per-person and per-finding SQLite reads remembered. Only for a pass that writes nothing between its
 * first and last derivation: settlement and the auto-review enqueue derive every finding and asked for the same few
 * hundred people tens of thousands of times per import.
 */
export function memoizedReads(dctx: DeriveContext): DeriveContext {
  const memo = <K, V>(read: (key: K) => V): ((key: K) => V) => {
    const known = new Map<K, V>();
    return (key) => {
      if (known.has(key)) return known.get(key) as V;
      const value = read(key);
      known.set(key, value);
      return value;
    };
  };
  return {
    ...dctx,
    people: memo(dctx.people),
    ...(dctx.activeReviewLeases ? { activeReviewLeases: memo(dctx.activeReviewLeases) } : {}),
  };
}

function buildDeriveCtx(ctx: Ctx, lookup: typeof designationLookup | undefined, repo: RepoContent | null): DeriveContext {
  let reviewTimes: { byRevId: Map<string, string>; byPair: Map<string, string> } | null = null;
  const getReviewTimes = () => {
    if (reviewTimes) return reviewTimes;
    const byRevId = new Map<string, string>();
    const byPair = new Map<string, string>();
    const leaseIdRows = readAll<{ id: string; recorded_at: string | null }>(
      ctx.db,
      (sql) =>
        sql`SELECT i.id, COALESCE(MAX(s.at), l.ended_at) AS recorded_at
            FROM lease_ids i
            JOIN leases l ON l.id = i.lease
            LEFT JOIN submissions s ON s.lease = l.id
            WHERE i.id LIKE 'REV-%'
            GROUP BY i.id, l.id, l.ended_at`,
    );
    for (const r of leaseIdRows) {
      if (!r.recorded_at) continue;
      const prev = byRevId.get(r.id);
      if (!prev || r.recorded_at > prev) byRevId.set(r.id, r.recorded_at);
    }
    const histRows = readAll<{ reviewer: number; subject: string; at: string }>(
      ctx.db,
      (sql) => sql`SELECT reviewer, subject, at FROM review_history WHERE at LIKE '%T%'`,
    );
    for (const r of histRows) {
      const baseSubject = r.subject.split("#")[0] ?? r.subject;
      const key = `${r.reviewer}|${baseSubject}`;
      const prev = byPair.get(key);
      if (!prev || r.at > prev) byPair.set(key, r.at);
    }
    reviewTimes = { byRevId, byPair };
    return reviewTimes;
  };
  return {
    policy: ctx.policy,
    now: ctx.now(),
    people: (id: number) => {
      const row = personRow(ctx, id);
      return { tier: (row?.tier ?? "T1") as Tier, badge: isBadge(ctx, id), conflicted: row ? isConflicted(ctx, row) : isImplementerId(ctx, id) };
    },
    designation: lookup?.(ctx, { repo }),
    // Independence (REQ-593, REQ-596, REQ-204): a review by an account linked to an author of its subject (flagged
    // cluster, recorded violation, declared second account) does not count toward quorum. Without links nothing changes.
    notCounted: linkedAccountNotCounted(ctx, repo),
    requireFinalAutoReview: requireFinalAutoReview(ctx),
    reviewRecordedAt: (reviewId, reviewer, subjectId) => {
      const times = getReviewTimes();
      return times.byRevId.get(reviewId) ?? times.byPair.get(`${reviewer}|${subjectId}`);
    },
    activeReviewLeases: (fid: string) =>
      readOne<{ n: number }>(
        ctx.db,
        (sql) => sql`SELECT COUNT(*) AS n FROM leases l JOIN tasks t ON t.id = l.task WHERE t.subject = ${fid} AND l.state = 'active'`,
      )?.n ?? 0,
    escalationClosed: escalationClosedLookup(ctx),
  };
}

const TRACK_BY_NODE: Record<string, string> = { PRF: "formal-methods", TVS: "engineering", ADP: "engineering", EXP: "writing" };

export interface SynthSpec {
  /** Rebuild only: restore this exact task ID (and availability) instead of drawing the next one. */
  restore?: { id: string; available_at: string };
  /** Skip review slot jitter so the synthetic task is claimable immediately. */
  immediate?: boolean;
  kind: string;
  subject: string;
  round: number;
  title: string;
  slots: number;
  badgeSlots: number;
  minTier: Tier;
  track: string;
  authors: number[];
  severity: string | null;
  targets: string[];
  baseline: string;
  /** Pin IDs the subject cites (issue 948). Omitted: the task's pins are left as they are. */
  pins?: string[];
  /** ADR 0033 follow-up tasks: their own scope and deliverable text (review tasks use the defaults). */
  scope?: string;
  deliverable?: string;
  /** Claim-order priority (default 0). Implementer focus tasks set it (ADR 0025 item 8). */
  priority?: number;
  /** False when title/scope embeds contributor-written text (forces Part 8 envelope). Default true. */
  scopeByMaintainer?: boolean;
  /** True when a newly synthesized task must bypass backlog deferral and enter the active window immediately. */
  unwindowed?: boolean;
  /** Extra fields for the `task.synthesize` audit entry, for tasks a rebuild restores from it (question sourcing, ADR 0040). */
  audit?: Record<string, unknown>;
  /** Campaign & bounded follow-up lineage metadata. */
  campaign?: string | null;
  parentTask?: string | null;
  followUpDepth?: number;
  maxFollowUpDepth?: number | null;
  followUpMin?: number | null;
  followUpMax?: number | null;
}

export function ensureSynthetic(ctx: Ctx, spec: SynthSpec, requestId: string, actor: string): boolean {
  const existing = readOne<{ id: string; slots: number; badge_slots: number; priority: number; base_state: string; subject_authors: string; baseline: string; pins: string }>(
    ctx.db,
    (sql) => sql`SELECT id, slots, badge_slots, priority, base_state, subject_authors, baseline, pins FROM tasks WHERE synthetic = 1 AND kind = ${spec.kind} AND subject = ${spec.subject} AND subject_round = ${spec.round}`,
  );
  if (existing) {
    // A subject can gain authors after its task was made: a graph-curation PR adds its curator to the node's authors.
    // Keep the stored list current so the own-work check (eligibleFor, protocol 7.1) sees them. Never drop an author:
    // whoever was an author once stays excluded from reviewing it.
    const stored = parseJson<number[]>(existing.subject_authors, []);
    const added = spec.authors.filter((a) => !stored.includes(a));
    if (added.length > 0) {
      const authors = [...stored, ...added];
      const authorsJson = JSON.stringify(authors);
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET subject_authors = ${authorsJson} WHERE id = ${existing.id}`);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.authors", object: existing.id, request_id: requestId, reason: "subject authors changed", data: { added, subject_authors: authors } });
    }
    // The subject moves to a new baseline or new pins after its task was made (a baseline-update PR, issue 948): an
    // open task follows it, so a lease names what the reviewer must check now. A done task keeps what it was reviewed at.
    const pins = spec.pins ? JSON.stringify(spec.pins) : existing.pins;
    if (existing.base_state === "open" && (existing.baseline !== spec.baseline || existing.pins !== pins)) {
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET baseline = ${spec.baseline}, pins = ${pins} WHERE id = ${existing.id}`);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.rebaseline", object: existing.id, prior_state: "open", new_state: "open", request_id: requestId, reason: "subject baseline or pins changed", data: { baseline: spec.baseline, pins: parseJson<string[]>(pins, []), prior: { baseline: existing.baseline, pins: parseJson<string[]>(existing.pins, []) } } });
    }
    // Policy changes (ADR 0032) reach open tasks: more slots (never fewer) and badge reservations dropped.
    if (existing.base_state === "open" && (existing.slots < spec.slots || existing.badge_slots > spec.badgeSlots)) {
      const nextSlots = Math.max(existing.slots, spec.slots);
      const nextBadgeSlots = Math.min(existing.badge_slots, spec.badgeSlots);
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET slots = ${nextSlots}, badge_slots = ${nextBadgeSlots} WHERE id = ${existing.id}`);
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.reslot", object: existing.id, prior_state: "open", new_state: "open", request_id: requestId, reason: "policy", data: { slots: nextSlots, badge_slots: nextBadgeSlots } });
    }
    if (existing.base_state === "open" && spec.priority !== undefined && existing.priority !== spec.priority) {
      const nextPriority = spec.priority;
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET priority = ${nextPriority} WHERE id = ${existing.id}`);
    }
    return false;
  }
  const now = ctx.now();
  const baseSubject = spec.subject.split("#")[0] as string;
  const merged = readOne<{ merged_at: string }>(ctx.db, (sql) => sql`SELECT merged_at FROM merges WHERE subject = ${baseSubject}`)?.merged_at;
  const [jlo, jhi] = ctx.policy.quorum.review_slot_jitter_minutes;
  const jitter = (jlo + ctx.random() * (jhi - jlo)) * MIN;
  const base = merged ? new Date(merged) : now;
  const available = spec.restore?.available_at ?? (spec.immediate ? iso(now) : iso(addMs(base, jitter)));
  // Generated tasks take IDs above GENERATED_TASK_ID_FLOOR from their own counter; repo task files stay at or below it
  // (validator rule task.id-range), so the two can never meet.
  const id = spec.restore?.id ?? nextGeneratedTaskId(ctx);
  if (spec.restore) bumpCounter(ctx, "TASK", parseIdNumber(id) ?? 0);
  const scope = spec.scope ?? `Assigned ${spec.kind} of ${spec.subject} (review round ${spec.round}). Follow protocol/templates/${spec.kind}.md.`;
  const trusted = spec.scopeByMaintainer === false ? 0 : 1;
  // Active task window (ADR 0041): a generated question enters the backlog when the active set is full.
  const backlog = placeNewTask(ctx, { kind: spec.kind, synthetic: 1, subject: spec.subject, slots: spec.slots, unwindowed: spec.unwindowed });
  const targetsJson = JSON.stringify(spec.targets);
  const pinsJson = JSON.stringify(spec.pins ?? []);
  const priority = spec.priority ?? 0;
  const deliverable = spec.deliverable ?? (spec.kind === "finding-review" ? "One review file: findings/<FND>/reviews/<REV>.md" : "One review file: reviews/<REV>.md");
  const authorsJson = JSON.stringify(spec.authors);
  const importedAt = iso(now);
  const campaign = spec.campaign ?? null;
  const parentTask = spec.parentTask ?? null;
  const followUpDepth = spec.followUpDepth ?? 0;
  const maxFollowUpDepth = spec.maxFollowUpDepth ?? null;
  const followUpMin = spec.followUpMin ?? null;
  const followUpMax = spec.followUpMax ?? null;
  writeSql(
    ctx.db,
    (sql) => sql`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, badge_slots, priority,
      points_basis, deliverable, base_state, synthetic, subject, subject_round, subject_authors, subject_severity, available_at, imported_at, backlog,
      campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max)
     VALUES (${id}, ${spec.kind}, ${spec.title}, ${scope}, ${trusted}, ${targetsJson}, ${spec.baseline}, ${pinsJson}, ${spec.track}, ${spec.minTier}, '[]', ${spec.slots}, ${spec.badgeSlots}, ${priority}, 'by-outcome', ${deliverable}, 'open', 1, ${spec.subject}, ${spec.round}, ${authorsJson}, ${spec.severity}, ${available}, ${importedAt}, ${backlog},
      ${campaign}, ${parentTask}, ${followUpDepth}, ${maxFollowUpDepth}, ${followUpMin}, ${followUpMax})`,
  );
  appendAudit(ctx.db, {
    at: importedAt, actor, op: "task.synthesize", object: id, prior_state: null, new_state: "open", request_id: requestId,
    reason: `${spec.kind} for ${spec.subject} round ${spec.round}`,
    data: { kind: spec.kind, subject: spec.subject, round: spec.round, slots: spec.slots, available_at: available, ...(spec.audit ?? {}), ...(backlog ? { backlog: true } : {}) },
  });
  return true;
}

export interface ImportResult {
  imported: number;
  changed: number;
  retired: number;
  ledger_posted: number;
  synthesized: number;
}

/**
 * Import task definitions and synthesize review slots from a checkout of `main`, then settle answered tasks and the
 * ledger. `opts.settle: false` skips both settlements: a rebuild replays `task.state` (`answered-retired` /
 * `answer-reverted`) and `ledger.post` entries from the audit log itself (REQ-614).
 */
export function importRepo(ctx: Ctx, requestId: string, actor = "system:import", repo: RepoContent = loadRepo(ctx.repoRoot), opts: { settle?: boolean } = {}): ImportResult {
  ctx.governance = loadGovernance(ctx.repoRoot);
  ctx.repo = repo;
  const res: ImportResult = { imported: 0, changed: 0, retired: 0, synthesized: 0, ledger_posted: 0 };
  const now = iso(ctx.now());
  const pinIds = new Set(repo.pins.map((p) => p.data.id));
  const pinById = new Map(repo.pins.map((p) => [p.data.id, p.data]));
  const currentPinByKey = new Map(
    repo.pins.filter((p) => p.data.baseline === repo.baselineCurrent).map((p) => [p.data.key, p.data]),
  );
  const lookupPinPath = (paths: Record<string, string> | undefined, relPath: string): string | undefined => {
    if (!paths || typeof paths !== "object") return undefined;
    if (Object.hasOwn(paths, relPath)) return paths[relPath];
    const dir = Object.keys(paths).find((k) => k.endsWith("/") && relPath.startsWith(k));
    return dir !== undefined ? paths[dir] : undefined;
  };
  const isPinCompatibleWithCurrent = (ref: { pin: string; path?: string; blob?: string }): boolean => {
    const oldPin = pinById.get(ref.pin);
    if (!oldPin) return false;
    if (oldPin.baseline === "EXT") return true;
    const curPin = currentPinByKey.get(oldPin.key);
    if (!curPin || oldPin.repo !== curPin.repo || oldPin.commit !== curPin.commit) return false;
    if (typeof ref.path === "string") {
      const curPaths = curPin.paths && typeof curPin.paths === "object" ? curPin.paths : {};
      if (Object.keys(curPaths).length > 0) {
        const curVal = lookupPinPath(curPaths, ref.path);
        if (curVal === undefined) return false;
        if (ref.blob !== undefined && curVal !== "unverified" && curVal !== ref.blob) return false;
        const oldVal = lookupPinPath(oldPin.paths, ref.path);
        if (oldVal !== undefined && oldVal !== "unverified" && curVal !== "unverified" && oldVal !== curVal) return false;
      }
    }
    return true;
  };
  // One count of the room in the active task window for the whole import (ADR 0041).
  withPlacement(ctx, () => tx(ctx.db, () => {
    seedCounters(ctx, repo);
    const existingTasks = new Map(readAll<TaskRow>(ctx.db, (sql) => sql`SELECT * FROM tasks`).map((t) => [t.id, t]));
    const bypassWindowCampaigns = bypassWindowCampaignIds(repo.campaigns);
    const seen = new Set<string>();
    for (const f of repo.tasks) {
      const d = f.data;
      seen.add(d.id);
      const pinRefs = d.pins ?? [];
      const cited = pinRefs.map((p) => p.pin);
      const missingPin = cited.some((p) => !pinIds.has(p));
      const baselineDiffers = d.baseline !== undefined && d.baseline !== repo.baselineCurrent;
      const compatibleCarry = !missingPin && baselineDiffers && pinRefs.length > 0 && pinRefs.every(isPinCompatibleWithCurrent);
      const stale = missingPin || (baselineDiffers && !compatibleCarry);
      // A repo task whose ID the API already gave to a task it generated (a review or follow-up task). Before the ID
      // ranges were split, proposals picked IDs ahead of the shared counter, and batches merged out of order met IDs
      // issued in between (2026-12-13: the import overwrote ten generated tasks, then failed on tasks_subject and
      // stopped). The repo file gets the ID. The generated task keeps everything else, its leases and notes included,
      // under a fresh ID in the generated range, so the repo task starts with no leases of its own.
      let prev = existingTasks.get(d.id);
      if (prev?.synthetic === 1) {
        moveGeneratedTask(ctx, prev, now, actor, requestId);
        prev = undefined;
      }
      let base = d.retired ? "retired" : d.paused ? "paused" : stale ? "stale-baseline" : "open";
      if ((base === "open" || base === "stale-baseline") && prev?.base_state === "done") base = "done";
      const bulkCap = typeof ctx.policy.dispatch.bulk_lead_research_priority_cap === "number" ? ctx.policy.dispatch.bulk_lead_research_priority_cap : null;
      const priority = d.kind === "lead-research" && !d.scope_author_maintainer && bulkCap !== null ? Math.min(d.priority ?? 0, bulkCap) : (d.priority ?? 0);
      const campaign = d.campaign ?? null;
      const parentTask = d.parent ?? null;
      const followUpDepth = d.follow_up_depth ?? 0;
      const maxFollowUpDepth = d.max_follow_up_depth ?? null;
      const followUpMin = d.follow_up_min ?? null;
      const followUpMax = d.follow_up_max ?? null;
      const fields = [
        d.kind, d.title, d.scope, d.scope_author_maintainer ? 1 : 0, JSON.stringify(d.targets ?? []), d.baseline ?? repo.baselineCurrent,
        JSON.stringify(cited), d.skill_track, d.min_tier, JSON.stringify(d.tools_needed ?? []), d.slots, priority,
        String(d.points_basis), d.deliverable ?? "", base, f.path, now,
        campaign, parentTask, followUpDepth, maxFollowUpDepth, followUpMin, followUpMax,
      ] as const;
      const bypassWindow = campaign !== null && bypassWindowCampaigns.has(campaign);
      if (!prev) {
        // Active task window (ADR 0041): a new task of a windowed kind is active while the active set has room and
        // enters the backlog otherwise, unless its campaign explicitly enables `bypass_active_window`. A task that is
        // not open takes no room: it waits in the backlog if it opens later. Tasks already here are not moved.
        const fresh = { kind: d.kind, synthetic: 0, slots: d.slots, unwindowed: bypassWindow };
        const backlog = base === "open" ? placeNewTask(ctx, fresh) : windowed(taskWindow(ctx), fresh) && !suppressed.has(ctx.db) ? 1 : 0;
        writeSql(
          ctx.db,
          (sql) => sql`INSERT INTO tasks (kind, title, scope, scope_by_maintainer, targets, baseline, pins, skill_track, min_tier, tools, slots, priority, points_basis,
            deliverable, base_state, path, imported_at, id, available_at, backlog,
            campaign, parent_task, follow_up_depth, max_follow_up_depth, follow_up_min, follow_up_max)
            VALUES (${fields[0]}, ${fields[1]}, ${fields[2]}, ${fields[3]}, ${fields[4]}, ${fields[5]}, ${fields[6]}, ${fields[7]}, ${fields[8]}, ${fields[9]}, ${fields[10]}, ${fields[11]}, ${fields[12]}, ${fields[13]}, ${fields[14]}, ${fields[15]}, ${fields[16]}, ${d.id}, ${now}, ${backlog},
            ${fields[17]}, ${fields[18]}, ${fields[19]}, ${fields[20]}, ${fields[21]}, ${fields[22]})`,
        );
        appendAudit(ctx.db, { at: now, actor, op: "task.import", object: d.id, prior_state: null, new_state: base, request_id: requestId, data: { kind: d.kind, slots: d.slots, path: f.path, ...(campaign ? { campaign } : {}), ...(backlog ? { backlog: true } : {}) } });
        res.imported++;
      } else {
        const unchanged =
          prev.kind === fields[0] &&
          prev.title === fields[1] &&
          prev.scope === fields[2] &&
          prev.scope_by_maintainer === fields[3] &&
          prev.targets === fields[4] &&
          prev.baseline === fields[5] &&
          prev.pins === fields[6] &&
          prev.skill_track === fields[7] &&
          prev.min_tier === fields[8] &&
          prev.tools === fields[9] &&
          prev.slots === fields[10] &&
          prev.priority === fields[11] &&
          prev.points_basis === fields[12] &&
          prev.deliverable === fields[13] &&
          prev.base_state === fields[14] &&
          prev.path === fields[15] &&
          prev.campaign === fields[17] &&
          prev.parent_task === fields[18] &&
          prev.follow_up_depth === fields[19] &&
          prev.max_follow_up_depth === fields[20] &&
          prev.follow_up_min === fields[21] &&
          prev.follow_up_max === fields[22];
        const promoteBypass = bypassWindow && base === "open" && prev.backlog === 1;
        if (!unchanged || promoteBypass) {
          const nextBacklog = promoteBypass ? 0 : prev.backlog;
          writeSql(
            ctx.db,
            (sql) => sql`UPDATE tasks SET kind=${fields[0]}, title=${fields[1]}, scope=${fields[2]}, scope_by_maintainer=${fields[3]}, targets=${fields[4]}, baseline=${fields[5]}, pins=${fields[6]}, skill_track=${fields[7]}, min_tier=${fields[8]}, tools=${fields[9]}, slots=${fields[10]},
              priority=${fields[11]}, points_basis=${fields[12]}, deliverable=${fields[13]}, base_state=${fields[14]}, path=${fields[15]}, imported_at=${fields[16]},
              campaign=${fields[17]}, parent_task=${fields[18]}, follow_up_depth=${fields[19]}, max_follow_up_depth=${fields[20]}, follow_up_min=${fields[21]}, follow_up_max=${fields[22]}, backlog=${nextBacklog} WHERE id = ${d.id}`,
          );
          if (prev.base_state !== base) {
            appendAudit(ctx.db, { at: now, actor, op: "task.state", object: d.id, prior_state: prev.base_state, new_state: base, request_id: requestId, reason: "reimport" });
            res.changed++;
          }
        }
      }
    }
    for (const t of readAll<Pick<TaskRow, "id" | "base_state">>(ctx.db, (sql) => sql`SELECT id, base_state FROM tasks WHERE synthetic = 0 AND base_state != 'retired'`)) {
      if (seen.has(t.id)) continue;
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'retired' WHERE id = ${t.id}`);
      appendAudit(ctx.db, { at: now, actor, op: "task.state", object: t.id, prior_state: t.base_state, new_state: "retired", request_id: requestId, reason: "removed-from-main" });
      res.retired++;
    }
    // Standing unsolicited-finding task (REQ-204, REQ-301).
    if (!taskRow(ctx, UNSOLICITED)) {
      writeSql(
        ctx.db,
        (sql) => sql`INSERT INTO tasks (id, kind, title, scope, scope_by_maintainer, skill_track, min_tier, slots, points_basis, deliverable, base_state, synthetic, available_at, imported_at)
         VALUES (${UNSOLICITED}, ${UNSOLICITED}, 'Unsolicited finding', 'Submit one out-of-band finding under a short lease.', 1, 'general', 'T1', ${UNBOUNDED}, 'by-outcome', 'findings/<FND>/finding.md', 'open', 1, ${now}, ${now})`,
      );
      appendAudit(ctx.db, { at: now, actor, op: "task.synthesize", object: UNSOLICITED, new_state: "open", request_id: requestId });
    }
    res.synthesized += synthesize(ctx, repo, requestId, actor);
    enrollGraveyardMission(ctx, repo);
    repairInPlaceTakeovers(ctx, now, actor, requestId);
    if (opts.settle !== false) {
      settleMisalignmentRepoDeliverables(ctx, repo, requestId, actor);
      settleAnsweredTasks(ctx, requestId, actor);
    }
  }));
  if (ctx.autoReview) tx(ctx.db, () => enqueueFromImport(ctx, repo, requestId));
  if (opts.settle !== false) res.ledger_posted = settleLedger(ctx, repo, requestId);
  tx(ctx.db, () => refreshAllTiers(ctx, requestId));
  return res;
}

/** Badge slot reservation only at the listed severities (ADR 0032; default: badge_required_at). */
function badgeSlotAt(q: Ctx["policy"]["quorum"], sev: string): boolean {
  const list = (q as { badge_slot_severities?: string[] }).badge_slot_severities ?? q.badge_required_at;
  return list.includes(sev);
}

const SHRINCS_NEXUS_RE =
  /\b(shrincs|libshrincs|p2mr|0xc2|0xc4|p-?521|tripwire|bip[- ]?360|checksigmux|pk_mux|multi_mux|wots(?:\+c|\+tw|-tw)?|fors|f?xmss|bxmss|uxmss|slh[-_ ]?dsa|sphincs|h_grind|script_verify_p2mr|witness[-_ ]v2|pqc)\b/i;
const SHRINCS_IDENT_RE = /(?:^|[^a-z0-9])(shrincs|libshrincs|p2mr|checksigmux|f?xmss|bxmss|uxmss)(?:$|[^a-z0-9])/i;
const SHRINCS_NEXUS_PATH_PREFIXES = ["src/crypto/shrincs", "src/crypto/p521", "src/script/p2mr", "doc/p2mr-pqc"];
const CORE_CONSENSUS_PIN_PREFIXES = [
  "src/crypto/shrincs",
  "src/crypto/p521",
  "src/script/p2mr",
  "src/script/interpreter",
  "doc/p2mr-pqc.md",
];
const QT_GUI_RE =
  /(?:^|[^A-Za-z0-9_-])src\/(?:qt|gui)\/|\bbitcoin-qt\b|\bIntro::|\b(?:QDialog|QWidget|QMainWindow|QMessageBox|PSBTOperationsDialog|WalletModel|ClientModel|OptionsModel|BitcoinGUI|GUIUtil|SendCoinsDialog|ReceiveCoinsDialog|CoinControlDialog|TransactionTableModel|AddressTableModel|SignVerifyMessageDialog|OpenURIDialog|RPCConsole|FreespaceChecker|PlatformStyle|Notificator)\b/i;
const CORE_WALLET_RE =
  /(?:^|[^A-Za-z0-9_-])src\/wallet\/|\b(?:CWallet|CoinGrinder|WalletBatch|CreateTransactionInternal|SelectCoins[A-Za-z0-9_]*|AbandonTransaction|feebumper|psbtbumpfee|importdescriptors|ProcessDescriptorImport)\b/i;

function stripRepoMentions(s: unknown): string {
  return typeof s === "string"
    ? s.replace(/shrincsnet\/[A-Za-z0-9_.-]+/gi, " ").replace(/shrincs\.review/gi, " ")
    : "";
}

function normFindingPinPath(p: unknown): string {
  return typeof p === "string" ? p.replace(/^\.?\/+/, "").toLowerCase() : "";
}

/**
 * Pure dispatch filter (dispatch-12): returns true when a finding's synthetic `finding-review` slots should be
 * deprioritized behind normal research/review work (`deprioritized_review_priority`, Class 6) because the finding
 * targets Qt/GUI surfaces or generic non-SHRINCS upstream Bitcoin Core (`net-node`) wallet/unpinned code.
 */
export function isDeprioritizedFindingForReview(f: FindingFrontMatter): boolean {
  const pins = Array.isArray(f.pins) ? f.pins : [];
  const targets = Array.isArray(f.targets) ? f.targets.filter((t): t is string => typeof t === "string") : [];
  const links = Array.isArray(f.links) ? f.links : [];

  const qtHaystack = [
    f.title,
    f.summary,
    f.claim,
    ...targets,
    ...pins.map((p) => `${p?.path ?? ""} ${p?.symbol ?? ""}`),
  ]
    .filter((x): x is string => typeof x === "string")
    .join("\n");
  if (
    pins.some((p) => {
      const path = normFindingPinPath(p?.path);
      return path.startsWith("src/qt/") || path.startsWith("src/gui/");
    })
    || QT_GUI_RE.test(qtHaystack)
  ) {
    return true;
  }

  const strippedNexusText = [
    stripRepoMentions(f.title),
    stripRepoMentions(f.summary),
    stripRepoMentions(f.claim),
    stripRepoMentions(f.evidence),
    ...targets.map(stripRepoMentions),
    ...pins.map((p) => `${stripRepoMentions(p?.path)} ${stripRepoMentions(p?.symbol)}`),
  ].join("\n");
  const hasShrincsNexus =
    SHRINCS_NEXUS_RE.test(strippedNexusText)
    || SHRINCS_IDENT_RE.test(strippedNexusText)
    || pins.some((p) => {
      const path = normFindingPinPath(p?.path);
      return SHRINCS_NEXUS_PATH_PREFIXES.some((pre) => path.startsWith(pre));
    });

  const refs = [
    ...targets,
    ...links.map((l) => (typeof l?.target === "string" ? l.target : "")),
    ...pins.map((p) => (typeof p?.pin === "string" ? p.pin : "")),
  ].filter(Boolean);
  const refsNetNode = refs.some(
    (r) => r === "IMP-net-node" || /^PIN-[A-Za-z0-9]+-net-node$/.test(r) || r.startsWith("COD-net-node-"),
  );
  const refsNetWallet =
    refs.some(
      (r) => r === "IMP-net-wallet" || /^PIN-[A-Za-z0-9]+-net-wallet$/.test(r) || r.startsWith("COD-net-wallet-"),
    )
    || /\bbdk-dev\b/i.test(`${f.title ?? ""} ${f.summary ?? ""} ${f.claim ?? ""} ${f.evidence ?? ""}`);

  if (refsNetNode && !refsNetWallet && !hasShrincsNexus) {
    const walletHaystack = [
      f.title,
      f.summary,
      f.claim,
      f.evidence,
      ...targets,
      ...pins.map((p) => `${p?.path ?? ""} ${p?.symbol ?? ""}`),
    ]
      .filter((x): x is string => typeof x === "string")
      .join("\n");
    const touchesCoreWallet =
      pins.some((p) => normFindingPinPath(p?.path).startsWith("src/wallet/"))
      || CORE_WALLET_RE.test(walletHaystack);
    const hasCoreShrincsPin = pins.some((p) => {
      const path = normFindingPinPath(p?.path);
      return path.length > 0 && CORE_CONSENSUS_PIN_PREFIXES.some((pre) => path.startsWith(pre));
    });
    if (touchesCoreWallet || !hasCoreShrincsPin) return true;
  }

  return false;
}

function synthesize(ctx: Ctx, repo: RepoContent, requestId: string, actor: string): number {
  let n = 0;
  const dctx = deriveCtx(ctx);
  const q = ctx.policy.quorum;
  // One query for every finding (not one per finding): the open review and escalation tasks, by subject.
  const openRounds = new Map<string, { id: string; subject_round: number }[]>();
  for (const t of readAll<{ id: string; subject: string; subject_round: number }>(
    ctx.db,
    (sql) => sql`SELECT id, subject, subject_round FROM tasks WHERE synthetic = 1 AND kind = 'finding-review' AND base_state = 'open' AND subject_round IS NOT NULL ORDER BY id`,
  )) {
    const list = openRounds.get(t.subject);
    if (list) list.push(t);
    else openRounds.set(t.subject, [t]);
  }
  for (const b of repo.findings) {
    const f = b.finding.data;
    for (const r of b.reviews) recordReviewHistory(ctx, r.data.authors?.[0], f.authors ?? [], f.id, r.data.created, "repo");
    const out = deriveFinding(b, dctx);
    markMatched(ctx, f.id, out.state === "accepted" ? "support" : out.state === "refuted" ? "refute" : out.state === "duplicate" ? "duplicate" : null,
      out.reviews.filter((r) => r.counted).map((r) => ({ reviewer: r.reviewer, verdict: r.verdict })));
    const sev = f.claimed_severity as Severity;
    // A finding that moved to a later review round: its open tasks of earlier rounds are retired, so no new reviewer
    // is sent to a round whose reviews no longer count (issue 1563).
    if (out.review_round > 1) retireSupersededFindingRounds(ctx, f.id, out.review_round, openRounds, requestId, actor);
    const reviewPriority = typeof ctx.policy.dispatch.review_priority === "number" ? ctx.policy.dispatch.review_priority : 60;
    const deprioritizedReviewPriority = typeof ctx.policy.dispatch.deprioritized_review_priority === "number"
      ? ctx.policy.dispatch.deprioritized_review_priority
      : 10;
    const isDeprio = isDeprioritizedFindingForReview(f);
    const effectiveReviewPrio = isDeprio ? deprioritizedReviewPriority : reviewPriority;
    if (out.state === "in-review" || out.state === "reopened") {
      n += ensureSynthetic(ctx, {
        kind: "finding-review", subject: f.id, round: out.review_round, title: `Review ${f.id} (round ${out.review_round})`,
        slots: (q.quorum[sev] ?? 2) + q.spare_review_slots, badgeSlots: badgeSlotAt(q, sev) ? 1 : 0,
        minTier: sev === "informational" || sev === "low" ? "T1" : "T2", track: "general", authors: f.authors ?? [], severity: sev,
        targets: [f.id], baseline: f.baseline ?? repo.baselineCurrent, pins: pinIdsOf(f), priority: effectiveReviewPrio,
      }, requestId, actor) ? 1 : 0;
    } else if (out.state === "escalated-review" || out.state === "contested") {
      n += ensureSynthetic(ctx, {
        kind: "finding-review", subject: `${f.id}${ESCALATION_SUFFIX}`, round: out.review_round, title: `Escalation review ${f.id} (round ${out.review_round})`,
        slots: q.escalation.extra_slots, badgeSlots: 0, minTier: q.escalation.slot_min_tier as Tier, track: "general",
        authors: f.authors ?? [], severity: sev, targets: [f.id], baseline: f.baseline ?? repo.baselineCurrent, pins: pinIdsOf(f), priority: effectiveReviewPrio,
      }, requestId, actor) ? 1 : 0;
    } else {
      // Decided: close open synthetic finding-review & escalation tasks only (never #second-look).
      const escalationSubject = `${f.id}${ESCALATION_SUFFIX}`;
      for (const t of readAll<{ id: string }>(
        ctx.db,
        (sql) => sql`SELECT id FROM tasks WHERE synthetic = 1 AND subject IN ${sql.in([f.id, escalationSubject])} AND base_state = 'open'`,
      )) {
        writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
        appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: SUBJECT_DECIDED });
      }
    }
  }
  const nodeReviews = repo.reviews;
  // Reviews by subject, and the subjects that have an open review task, read once: the loops below visit every
  // node and graveyard record, and almost all of them have neither.
  const noReviews: typeof nodeReviews = [];
  const reviewsBySubject = new Map<string, typeof nodeReviews>();
  for (const r of nodeReviews) {
    const list = reviewsBySubject.get(r.data.subject);
    if (list) list.push(r);
    else reviewsBySubject.set(r.data.subject, [r]);
  }
  const reviewsOf = (id: string) => reviewsBySubject.get(id) ?? noReviews;
  const openReviewSubjects = new Set(readAll<{ subject: string }>(
    ctx.db,
    (sql) => sql`SELECT DISTINCT subject FROM tasks WHERE synthetic = 1 AND kind IN ${sql.in(OBJECT_REVIEW_KINDS)} AND base_state = 'open' AND subject IS NOT NULL`,
  ).map((t) => t.subject));
  const closeReviewTasks = (id: string) => {
    if (openReviewSubjects.has(id)) closeSubjectReviewTasks(ctx, id, requestId, actor);
  };
  const subjectAuthors = new Map<string, number[]>();
  for (const x of repo.nodes) subjectAuthors.set(x.data.id, x.data.authors ?? []);
  for (const x of repo.graveyard) if (!subjectAuthors.has(x.data.id)) subjectAuthors.set(x.data.id, x.data.authors ?? []);
  for (const r of nodeReviews) {
    recordReviewHistory(ctx, r.data.authors?.[0], subjectAuthors.get(r.data.subject) ?? [], r.data.subject, r.data.created, "repo");
  }
  for (const node of repo.nodes) {
    const id = node.data.id;
    if (typeof id !== "string") continue;
    const nodeRevs = reviewsOf(id);
    const status = deriveNodeStatus(node, nodeRevs, dctx, undefined, repo.decisions);
    const nodeRound = nodeRevs.length > 0 ? Math.max(...nodeRevs.map((r) => r.data.review_round ?? 1)) : 1;
    const countedNodeRevs = classifyReviews(id, node.data.authors ?? [], nodeRevs, nodeRound, dctx).filter((r) => r.counted);
    markMatched(ctx, id, status === "accepted" ? "support" : status === "rejected" ? "refute" : null,
      countedNodeRevs.map((r) => ({ reviewer: r.reviewer, verdict: r.verdict })));
    // Decided (accepted or rejected, by reviews or by the automatic designation, ADR 0035) or deprecated: no review
    // task is made, and one made while the node was a draft is closed, as for a decided finding above.
    if (status !== "draft") {
      closeReviewTasks(id);
      continue;
    }
    reopenSubjectReviewTasks(ctx, id, requestId, actor);
    const prefix = id.split("-")[0] as string;
    const isProof = prefix === "PRF";
    n += ensureSynthetic(ctx, {
      kind: isProof ? "statement-check" : "object-review", subject: id, round: 1, title: `${isProof ? "Statement check" : "Object review"} of ${id}`,
      slots: (isProof ? (q.quorum.medium ?? 3) : q.curated_node.accept_supporting) + q.spare_review_slots, badgeSlots: isProof && badgeSlotAt(q, "medium") ? 1 : 0,
      minTier: isProof ? "T2" : "T1", track: TRACK_BY_NODE[prefix] ?? "general", authors: node.data.authors ?? [], severity: null,
      targets: [id], baseline: node.data.baseline ?? repo.baselineCurrent, pins: pinIdsOf(node.data),
    }, requestId, actor) ? 1 : 0;
  }
  const nullResultRequired = q.deliverables.null_result_object_reviews_required;
  for (const g of repo.graveyard) {
    if (g.data.kind !== "failed-refutation" && g.data.kind !== "null-result") continue;
    const required = g.data.kind === "null-result" && typeof nullResultRequired === "number"
      ? nullResultRequired
      : ((q.deliverables.object_reviews_required as number) ?? 2);
    const reviews = reviewsOf(g.data.id);
    // Matched exactly as for a node (owner decision 2026-12-12, ADR 0032): the verdict agrees with the record's
    // derived status, so these reviews count for T3 and are paid `review_matched_object` (`matchedObjectReviews`).
    const status = deriveNodeStatus(g as RecordFile<CommonFrontMatter>, reviews, dctx, undefined, repo.decisions);
    const grvRound = reviews.length > 0 ? Math.max(...reviews.map((r) => r.data.review_round ?? 1)) : 1;
    const countedGrvRevs = classifyReviews(g.data.id, g.data.authors ?? [], reviews, grvRound, dctx).filter((r) => r.counted);
    markMatched(ctx, g.data.id, status === "accepted" ? "support" : status === "rejected" ? "refute" : null,
      countedGrvRevs.map((r) => ({ reviewer: r.reviewer, verdict: r.verdict })));
    if (required <= 0 || reviews.length >= required) {
      closeReviewTasks(g.data.id);
      continue;
    }
    reopenSubjectReviewTasks(ctx, g.data.id, requestId, actor);
    n += ensureSynthetic(ctx, {
      kind: "object-review", subject: g.data.id, round: 1, title: `Object review of ${g.data.id}`, slots: required + q.spare_review_slots,
      badgeSlots: 0, minTier: "T1", track: "general", authors: g.data.authors ?? [], severity: null, targets: [g.data.id], baseline: g.data.baseline ?? repo.baselineCurrent, pins: pinIdsOf(g.data),
    }, requestId, actor) ? 1 : 0;
  }
  n += synthesizeFollowUps(ctx, repo, requestId, actor);
  return n;
}

/** The pin IDs a record cites in its `pins` front matter. */
function pinIdsOf(data: { pins?: unknown }): string[] {
  return (Array.isArray(data.pins) ? data.pins : []).map((p) => (p as { pin?: unknown })?.pin).filter((p): p is string => typeof p === "string");
}

/** Audit reason of a review task the import closed because its subject no longer needs reviews. */
export const SUBJECT_DECIDED = "subject-decided";
const SUBJECT_UNDECIDED = "subject-undecided";
/** Audit reason of a finding-review or escalation task retired because its finding moved to a later review round (issue 1563). */
export const ROUND_SUPERSEDED = "round-superseded";

/**
 * Retire the open `finding-review` and escalation tasks of `findingId` whose round is before `currentRound`
 * (issue 1563). `open` holds the open tasks by subject, read once per import. Second-look tasks are not touched:
 * their subject has its own suffix and their rounds are numbered separately. Only `base_state` moves; leases stay
 * as they are, and an active one is told to stop at its next heartbeat.
 */
function retireSupersededFindingRounds(ctx: Ctx, findingId: string, currentRound: number, open: Map<string, { id: string; subject_round: number }[]>, requestId: string, actor: string): void {
  for (const subject of [findingId, `${findingId}${ESCALATION_SUFFIX}`]) {
    for (const t of open.get(subject) ?? []) {
      if (t.subject_round >= currentRound) continue;
      writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'retired' WHERE id = ${t.id}`);
      appendAudit(ctx.db, {
        at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "retired", request_id: requestId,
        reason: ROUND_SUPERSEDED, data: { subject: findingId, task_subject: subject, prior_round: t.subject_round, current_round: currentRound },
      });
    }
  }
}
/** The synthetic review kinds whose subject is a graph node, a deliverable or a graveyard record (round 1, subject = its ID). */
const OBJECT_REVIEW_KINDS: readonly string[] = ["object-review", "statement-check"];

/**
 * Close the open review task of a node or graveyard record that needs no more reviews, so its free slots are no
 * longer dispatched (the queue serves undecided subjects instead). Only `base_state` moves: leases already active on
 * the task are not touched and may still heartbeat, submit and be credited. Second-look and focus tasks have a
 * suffixed subject and are not matched.
 */
function closeSubjectReviewTasks(ctx: Ctx, subject: string, requestId: string, actor: string): void {
  for (const t of readAll<{ id: string }>(
    ctx.db,
    (sql) => sql`SELECT id FROM tasks WHERE synthetic = 1 AND kind IN ${sql.in(OBJECT_REVIEW_KINDS)} AND subject = ${subject} AND base_state = 'open'`,
  )) {
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
    appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: SUBJECT_DECIDED, data: { subject } });
  }
}

/**
 * The reverse: a subject that is undecided again (its designation was cleared, or its reviews now meet both
 * thresholds) gets its review task back. Without this the closed task would block a new one for good, because a
 * subject has one review task per round. Only tasks closed by `closeSubjectReviewTasks` are reopened.
 */
function reopenSubjectReviewTasks(ctx: Ctx, subject: string, requestId: string, actor: string): void {
  for (const t of readAll<{ id: string }>(
    ctx.db,
    (sql) => sql`SELECT id FROM tasks WHERE synthetic = 1 AND kind IN ${sql.in(OBJECT_REVIEW_KINDS)} AND subject = ${subject} AND base_state = 'done'`,
  )) {
    if (!closedAsDecided(ctx, t.id)) continue;
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'open' WHERE id = ${t.id}`);
    appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "done", new_state: "open", request_id: requestId, reason: SUBJECT_UNDECIDED, data: { subject } });
  }
}

/** Whether the task's last recorded state change is the import closing it for a decided subject. */
export function closedAsDecided(ctx: Ctx, taskId: string): boolean {
  return readOne<{ reason: string | null }>(
    ctx.db,
    (sql) => sql`SELECT reason FROM audit WHERE object = ${taskId} AND op = 'task.state' ORDER BY seq DESC LIMIT 1`,
  )?.reason === SUBJECT_DECIDED;
}

/**
 * ADR 0033: every open follow-up (proposed, not promoted, deduped, rate-limited by `autoTaskFollowUps`) becomes a
 * synthetic lead-research task whose subject is the derived lead ID. `subject_authors` holds the askers, who cannot
 * claim it (`independence:own-question` in eligibleFor). Promoted or vanished follow-ups close their open task.
 */
export const FOLLOW_UP_REMOVED = "follow-up-promoted-or-removed";
export const FOLLOW_UP_RESTORED = "follow-up-restored";

function synthesizeFollowUps(ctx: Ctx, repo: RepoContent, requestId: string, actor: string): number {
  const pol = followUpPolicy(ctx.policy);
  const all_ = deriveFollowUps(repo);
  const campaigns = campaignById(repo.campaigns);

  // Map every carrying record (finding, graveyard, coverage) to its originating task/lease and pins
  // so depth-bounded follow-up fan-out and campaign budgets are enforced deterministically.
  const carrierOrigin = new Map<string, { taskId: string | null; leaseId: string | null; pins: string[] }>();
  for (const b of repo.findings) {
    const f = b.finding.data;
    carrierOrigin.set(f.id, {
      taskId: typeof f.task === "string" ? f.task : null,
      leaseId: typeof f.lease === "string" ? f.lease : null,
      pins: pinIdsOf(f),
    });
  }
  for (const g of repo.graveyard) {
    const d = g.data;
    const taskId = typeof d.task === "string"
      ? d.task
      : (typeof d.subject === "string" && d.subject.startsWith("TASK-") ? d.subject : null);
    carrierOrigin.set(d.id, {
      taskId,
      leaseId: typeof d.lease === "string" ? d.lease : null,
      pins: pinIdsOf(d),
    });
  }
  for (const c of repo.coverage) {
    const d = c.data as { id?: unknown; task?: unknown; lease?: unknown; pins?: unknown };
    if (typeof d.id !== "string") continue;
    carrierOrigin.set(d.id, {
      taskId: typeof d.task === "string" ? d.task : null,
      leaseId: typeof d.lease === "string" ? d.lease : null,
      pins: pinIdsOf(d as { pins?: { pin?: unknown }[] }),
    });
  }

  // Resolve lease -> task for carriers that cite a lease without an explicit task ID.
  const leaseIds = new Set<string>();
  for (const d of all_) {
    const o = carrierOrigin.get(d.source);
    if (o && !o.taskId && o.leaseId) leaseIds.add(o.leaseId);
  }
  const leaseToTask = new Map<string, string>();
  if (leaseIds.size > 0) {
    for (const r of readAll<{ id: string; task: string }>(
      ctx.db,
      (sql) => sql`SELECT id, task FROM leases WHERE id IN ${sql.in([...leaseIds])}`,
    )) {
      leaseToTask.set(r.id, r.task);
    }
  }

  // Load lineage metadata for every referenced parent task in one batched query.
  const parentTaskIds = new Set<string>();
  for (const d of all_) {
    const o = carrierOrigin.get(d.source);
    const tid = o?.taskId ?? (o?.leaseId ? leaseToTask.get(o.leaseId) ?? null : null);
    if (tid) parentTaskIds.add(tid);
  }
  interface ParentLineage {
    id: string;
    campaign: string | null;
    follow_up_depth: number;
    max_follow_up_depth: number | null;
    pins: string;
    skill_track: string;
  }
  const parentById = new Map<string, ParentLineage>();
  if (parentTaskIds.size > 0) {
    for (const r of readAll<ParentLineage>(
      ctx.db,
      (sql) => sql`SELECT id, campaign, follow_up_depth, max_follow_up_depth, pins, skill_track FROM tasks WHERE id IN ${sql.in([...parentTaskIds])}`,
    )) {
      parentById.set(r.id, r);
    }
  }

  const campaignCounts = new Map<string, number>();
  for (const r of readAll<{ campaign: string; n: number }>(
    ctx.db,
    (sql) => sql`SELECT campaign, COUNT(*) AS n FROM tasks WHERE campaign IS NOT NULL GROUP BY campaign`,
  )) {
    campaignCounts.set(r.campaign, r.n);
  }

  const existingLeadTasks = new Map<string, { id: string; kind: string; base_state: string }>();
  const followUpLike = `${FOLLOW_UP_SUBJECT_PREFIX}%`;
  for (const t of readAll<{ id: string; kind: string; base_state: string; subject: string }>(
    ctx.db,
    (sql) => sql`SELECT id, kind, base_state, subject FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE ${followUpLike} AND subject_round = 1`,
  )) {
    existingLeadTasks.set(t.subject, t);
  }

  interface ResolvedFollowUpMeta {
    campaign: CampaignConfig | null;
    parent: ParentLineage | null;
    childDepth: number;
    maxDepth: number | null;
    pins: string[];
  }
  const metaByLeadId = new Map<string, ResolvedFollowUpMeta>();
  const excludeIds = new Set<string>();
  const bypassDailyCapIds = new Set<string>();

  for (const d of all_) {
    const o = carrierOrigin.get(d.source);
    const tid = o?.taskId ?? (o?.leaseId ? leaseToTask.get(o.leaseId) ?? null : null);
    const parent = tid ? parentById.get(tid) ?? null : null;
    const campaign = parent?.campaign ? campaigns.get(parent.campaign) ?? null : null;
    const parentDepth = parent?.follow_up_depth ?? 0;
    const maxDepth = parent?.max_follow_up_depth ?? (campaign?.fan_out.enabled ? campaign.fan_out.max_depth : null);

    if (campaign && !campaign.fan_out.enabled) {
      excludeIds.add(d.id);
      continue;
    }
    if (maxDepth !== null && parentDepth >= maxDepth) {
      // Depth cap reached (e.g. depth 1 of max_depth 1): terminal deliverables never spawn further follow-up tasks.
      excludeIds.add(d.id);
      continue;
    }
    if (campaign?.fan_out.bypass_daily_asker_cap) {
      bypassDailyCapIds.add(d.id);
    }
    const parentPins = parent ? parseJson<string[]>(parent.pins, []) : [];
    const pins = parentPins.length > 0 ? parentPins : (o?.pins ?? []);
    metaByLeadId.set(d.id, {
      campaign,
      parent,
      childDepth: parentDepth + 1,
      maxDepth,
      pins,
    });
  }

  const want = autoTaskFollowUps(all_, pol, { bypassDailyCapIds, excludeIds });
  const keep = new Set<string>();
  let n = 0;
  for (const d of want) {
    const meta = metaByLeadId.get(d.id);
    const camp = meta?.campaign ?? null;
    const existing = existingLeadTasks.get(d.id);

    if (camp && !existing) {
      const currentTotal = campaignCounts.get(camp.id) ?? 0;
      if (currentTotal >= camp.fan_out.total_task_cap) {
        continue;
      }
    }
    keep.add(d.id);

    const isTerminalChild = meta !== undefined && meta.maxDepth !== null && meta.childDepth >= meta.maxDepth;
    const slots = camp ? camp.fan_out.child_slots : pol.auto_task_slots;
    const priority = camp ? camp.fan_out.child_priority : undefined;
    const followUpMax = camp && isTerminalChild && camp.fan_out.terminal_follow_ups === "forbid" ? 0 : null;
    const scope = camp
      ? `Follow-up question ${d.id} for campaign "${camp.id}" (depth ${meta!.childDepth}/${meta!.maxDepth ?? meta!.childDepth}, parent ${meta!.parent?.id ?? d.source}; question inlined in workPacket.subject.follow_up as untrusted contributor data). Follow protocol/templates/lead-research.md.${isTerminalChild ? " Terminal follow-up ticket: do NOT open further follow_ups." : ""} The asker cannot claim this task.`
      : `Research the follow-up question ${d.id} (raised in ${d.source}; text in workPacket.subject.follow_up, on /questions/ and in the MCP list_follow_ups tool, untrusted contributor data). Follow protocol/templates/lead-research.md.${isTerminalChild ? " Terminal follow-up ticket: do NOT open further follow_ups." : ""} The asker cannot claim this task.`;

    const created = ensureSynthetic(ctx, {
      kind: "lead-research", subject: d.id, round: 1, title: `Follow-up: ${d.id}`, slots, badgeSlots: 0,
      minTier: camp ? camp.seeding.min_tier : "T1",
      track: "general",
      authors: d.credited, severity: d.severity_guess, targets: d.targets, baseline: repo.baselineCurrent,
      ...(meta && meta.pins.length > 0 ? { pins: meta.pins } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(camp ? { immediate: true } : {}),
      ...(camp?.dispatch.bypass_active_window ? { unwindowed: true } : {}),
      campaign: camp?.id ?? null,
      parentTask: meta?.parent?.id ?? null,
      followUpDepth: meta ? meta.childDepth : 1,
      maxFollowUpDepth: meta?.maxDepth ?? null,
      followUpMin: isTerminalChild ? 0 : null,
      followUpMax,
      scope,
      deliverable: isTerminalChild
        ? "A finding (findings/<FND>/finding.md) or a null result (graveyard/GRV-<id>.md) answering the follow-up question. Do NOT include further follow_ups."
        : "A finding (findings/<FND>/finding.md) or a null result (graveyard/GRV-<id>.md) answering the question",
    }, requestId, actor);
    if (created) {
      if (camp) campaignCounts.set(camp.id, (campaignCounts.get(camp.id) ?? 0) + 1);
      n++;
      continue;
    }
    if (existing && existing.base_state === "done") {
      const lastReason = readOne<{ reason: string | null }>(
        ctx.db,
        (sql) => sql`SELECT reason FROM audit WHERE object = ${existing.id} AND op = 'task.state' ORDER BY seq DESC LIMIT 1`,
      )?.reason;
      if (lastReason === FOLLOW_UP_REMOVED && answerOf(ctx, existing) === null) {
        const backlog = placeNewTask(ctx, { kind: "lead-research", synthetic: 1, subject: d.id, slots, unwindowed: camp?.dispatch.bypass_active_window === true });
        const restoredSlots = Math.max(slots, 1);
        writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'open', slots = ${restoredSlots}, backlog = ${backlog} WHERE id = ${existing.id}`);
        appendAudit(ctx.db, {
          at: iso(ctx.now()), actor, op: "task.state", object: existing.id, prior_state: "done", new_state: "open",
          request_id: requestId, reason: FOLLOW_UP_RESTORED, data: { subject: d.id, backlog: backlog === 1 },
        });
        n++;
      }
    }
  }
  for (const t of readAll<{ id: string; subject: string }>(
    ctx.db,
    (sql) => sql`SELECT id, subject FROM tasks WHERE synthetic = 1 AND kind = 'lead-research' AND subject LIKE ${followUpLike} AND base_state = 'open'`,
  )) {
    if (keep.has(t.subject)) continue;
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
    appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: FOLLOW_UP_REMOVED, data: { subject: t.subject } });
  }
  return n;
}

// ---- answered questions (ADR 0037 amendment "answered questions leave the directed class", dispatch-3) ----------

/** Task kinds that ask a question: a merged deliverable that cites such a task answers it. */
export const ANSWERABLE_KINDS: readonly string[] = ["lead-research"];
/** Audit reason (`task.state`, open → done) of an answered task retired after repeated already-reported releases. */
export const ANSWERED_RETIRED = "answered-retired";
/** Audit reason (`task.state`, done → open) of a retired answered task whose answer is no longer on `main`. */
export const ANSWER_REVERTED = "answer-reverted";
/** Default for `dispatch.answered_retire_after`. */
export const ANSWERED_RETIRE_AFTER_DEFAULT = 2;

interface AnswerIndex {
  /** Task ID → records whose `subject` (graveyard) or `task` (finding, coverage note) names it. */
  byTask: Map<string, Set<string>>;
  /** Lease ID → records whose `lease` field names it. */
  byLease: Map<string, Set<string>>;
  /** Record ID → its `lease` field. */
  leaseOf: Map<string, string>;
  /** Record ID → its explicit `TASK-...` ID (from `task` or `subject`), when one is named. */
  taskOf: Map<string, string>;
  /** Record ID → its author GitHub user IDs, used when a record omits the optional `lease` field. */
  authorsOf: Map<string, number[]>;
}
const answerIndexes = new WeakMap<RepoContent, AnswerIndex>();

/** Records on `main` that can answer a task, indexed once per loaded repo. A withdrawn finding answers nothing. */
function answerIndex(repo: RepoContent): AnswerIndex {
  const cached = answerIndexes.get(repo);
  if (cached) return cached;
  const idx: AnswerIndex = { byTask: new Map(), byLease: new Map(), leaseOf: new Map(), taskOf: new Map(), authorsOf: new Map() };
  const put = (m: Map<string, Set<string>>, key: unknown, id: string) => {
    if (typeof key !== "string" || !key) return;
    const s = m.get(key) ?? new Set<string>();
    s.add(id);
    m.set(key, s);
  };
  const add = (id: unknown, task: unknown, lease: unknown, authors: unknown) => {
    if (typeof id !== "string") return;
    put(idx.byTask, task, id);
    put(idx.byLease, lease, id);
    if (typeof lease === "string" && lease) idx.leaseOf.set(id, lease);
    if (typeof task === "string" && task.startsWith("TASK-")) idx.taskOf.set(id, task);
    if (Array.isArray(authors)) idx.authorsOf.set(id, authors.filter((x): x is number => typeof x === "number"));
  };
  for (const g of repo.graveyard) {
    // A record written under one task that names another task as its `subject` (a misalignment cross-check names
    // the older task its graveyard record was about) answers only its own task. The gate cannot tie that `subject`
    // to the branch, so counting it would let any holder of a generated task retire any open task.
    const ownTask = typeof g.data.task === "string" && g.data.task.startsWith("TASK-") ? g.data.task : undefined;
    const subject: unknown = g.data.subject;
    const foreignSubject = ownTask !== undefined && typeof subject === "string" && subject.startsWith("TASK-") && subject !== ownTask;
    add(g.data.id, foreignSubject ? undefined : subject, g.data.lease, g.data.authors);
    if (typeof g.data.task === "string" && g.data.task.startsWith("TASK-")) {
      put(idx.byTask, g.data.task, g.data.id);
      idx.taskOf.set(g.data.id, g.data.task);
    }
  }
  for (const b of repo.findings) if (!b.withdrawal) add(b.finding.data.id, b.finding.data.task, b.finding.data.lease, b.finding.data.authors);
  for (const c of repo.coverage) add(c.data.id, c.data.task, c.data.lease, c.data.authors);
  answerIndexes.set(repo, idx);
  return idx;
}

/**
 * Whether a record that names a lease of `taskId` in its `lease` field answers that task. A record that names the
 * task itself does (the gate ties a new record's `task` to its branch). One that names another task does not. One
 * that names no task (an unsolicited finding, or an older record) does only when the lease's holder is one of its
 * authors: `lease` is front matter no gate ties to the pull request author, so without this anyone could name a
 * lease on any open task and have that task retired as answered.
 */
function leaseRecordAnswers(idx: AnswerIndex, record: string, taskId: string, holder: number): boolean {
  const explicit = idx.taskOf.get(record);
  if (explicit) return explicit === taskId;
  return (idx.authorsOf.get(record) ?? []).includes(holder);
}

/** Lease recorded on a merged repo record, if any. Used to distinguish a holder's own answer from another's. */
export function answerRecordLease(ctx: Ctx, recordId: string): string | null {
  return ctx.repo ? (answerIndex(ctx.repo).leaseOf.get(recordId) ?? null) : null;
}

/** Author user IDs recorded on a merged repo record. Fallback when a record (e.g. graveyard) omits `lease`. */
export function answerRecordAuthors(ctx: Ctx, recordId: string): number[] {
  return ctx.repo ? (answerIndex(ctx.repo).authorsOf.get(recordId) ?? []) : [];
}

const repoTaskMetas = new WeakMap<RepoContent, Map<string, { kind: string; title: string }>>();

/** Repo task `(kind, title)` lookup cached once per `RepoContent` so answered repo tasks need no SQLite read. */
function repoTaskMeta(repo: RepoContent): Map<string, { kind: string; title: string }> {
  const cached = repoTaskMetas.get(repo);
  if (cached) return cached;
  const m = new Map<string, { kind: string; title: string }>();
  for (const f of repo.tasks) {
    if (typeof f.data.id === "string" && typeof f.data.kind === "string" && typeof f.data.title === "string") {
      m.set(f.data.id, { kind: f.data.kind, title: f.data.title });
    }
  }
  repoTaskMetas.set(repo, m);
  return m;
}

interface AnsweredDupCache {
  policyKey: string;
  strictSet: Set<string>;
  /** Task IDs already reflected in `byKind` (including non-matching / non-task IDs so they are never re-queried). */
  indexed: Set<string>;
  /** Per-kind `TitleIndex` of answered `single_answer_kinds` tasks. */
  byKind: Map<string, TitleIndex<"answered">>;
}
const answeredDupCaches = new WeakMap<Db, AnsweredDupCache>();

const isSourcingTask = (t: { synthetic: number; subject: string | null }): boolean =>
  t.synthetic === 1 && (!!t.subject?.endsWith("#sourcing") || !!t.subject?.endsWith("#misalignment"));

function answeredPolicyKey(ctx: Ctx, strictKinds: readonly string[]): string {
  const pol = followUpPolicy(ctx.policy);
  return `${strictKinds.join(",")}|${pol.min_tokens}|${pol.similarity}`;
}

const followUpTextCache = new WeakMap<RepoContent, Map<string, string[]>>();

function followUpTextsBySubject(repo: RepoContent): Map<string, string[]> {
  let cached = followUpTextCache.get(repo);
  if (cached) return cached;
  cached = new Map();
  for (const d of deriveFollowUps(repo)) {
    const texts = [d.title, d.question].filter((s): s is string => typeof s === "string" && s.length > 0);
    cached.set(d.id, texts);
  }
  followUpTextCache.set(repo, cached);
  return cached;
}

/**
 * Semantic texts used for duplicate-work screening on a task (`#28844`, `#28448`, `#27745`).
 * Synthetic `LEAD-auto-*` and `ASK-*`/`IMN-*` tasks store placeholder display titles (`"Follow-up: LEAD-auto-..."`,
 * `"Question: ASK-..."`) for envelope safety, so duplicate checks must compare their underlying follow-up/question text
 * rather than matching unrelated sibling tasks on their shared placeholder tokens.
 */
export function taskDuplicateTexts(
  ctx: Ctx,
  t: Pick<TaskRow, "title" | "synthetic" | "subject" | "kind">,
): string[] {
  if (t.synthetic === 1 && t.kind === "lead-research" && typeof t.subject === "string") {
    if (LEAD_AUTO_ID.test(t.subject)) {
      return ctx.repo ? (followUpTextsBySubject(ctx.repo).get(t.subject) ?? []) : [];
    }
    if (/^(?:ASK|IMN)-\d+#(?:question|focus)$/.test(t.subject)) {
      const entryId = t.subject.split("#")[0] as string;
      const row = readOne<{ body: string }>(ctx.db, (sql) => sql`SELECT body FROM implementer_entries WHERE id = ${entryId}`);
      if (!row?.body) return [];
      const parts = row.body.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
      return parts.length > 1 ? [parts[0]!, parts.slice(1).join(" ")] : parts;
    }
  }
  return [t.title];
}

function addTextsToKindIndex(
  ctx: Ctx,
  byKind: Map<string, TitleIndex<"answered">>,
  kind: string,
  id: string,
  texts: readonly string[],
): void {
  if (texts.length === 0) return;
  let idx = byKind.get(kind);
  if (!idx) {
    idx = new TitleIndex<"answered">(ctx.policy);
    byKind.set(kind, idx);
  }
  for (const text of texts) idx.add(id, text, "answered");
}

function warmAnsweredDuplicateCache(
  ctx: Ctx,
  strictKinds: readonly string[],
  tasks: readonly TaskRow[],
  answered: ReadonlySet<string>,
): void {
  const strictSet = new Set(strictKinds);
  const byKind = new Map<string, TitleIndex<"answered">>();
  const indexed = new Set<string>();
  const byId = new Map<string, TaskRow>();
  for (const t of tasks) byId.set(t.id, t);
  const repoMeta = ctx.repo ? repoTaskMeta(ctx.repo) : null;
  for (const id of answered) {
    indexed.add(id);
    const t = byId.get(id);
    if (t) {
      if (strictSet.has(t.kind) && !isSourcingTask(t)) addTextsToKindIndex(ctx, byKind, t.kind, t.id, taskDuplicateTexts(ctx, t));
      continue;
    }
    const meta = repoMeta?.get(id);
    if (meta && strictSet.has(meta.kind)) addTextsToKindIndex(ctx, byKind, meta.kind, id, [meta.title]);
  }
  answeredDupCaches.set(ctx.db, { policyKey: answeredPolicyKey(ctx, strictKinds), strictSet, indexed, byKind });
}

function noteAnsweredDuplicate(ctx: Ctx, t: Pick<TaskRow, "id" | "kind" | "title" | "synthetic" | "subject">): void {
  const cache = answeredDupCaches.get(ctx.db);
  if (!cache) return;
  const strictKinds = singleAnswerKinds(ctx);
  if (cache.policyKey !== answeredPolicyKey(ctx, strictKinds)) {
    answeredDupCaches.delete(ctx.db);
    return;
  }
  if (cache.indexed.has(t.id)) return;
  cache.indexed.add(t.id);
  if (cache.strictSet.has(t.kind) && !isSourcingTask(t)) addTextsToKindIndex(ctx, cache.byKind, t.kind, t.id, taskDuplicateTexts(ctx, t));
}

/**
 * Per-kind `TitleIndex` of answered `single_answer_kinds` tasks, cached per DB and updated incrementally.
 * Resolves repo tasks from `ctx.repo` and active tasks from memory first, so steady-state `nextTask` and `claimTask`
 * read zero answered rows from the `tasks` table (preserving ADR 0041 O(window) bounds).
 */
export function answeredDuplicateIndex(
  ctx: Ctx,
  strictKinds: readonly string[],
  answered: ReadonlySet<string>,
  activeTasks?: readonly TaskRow[],
): Map<string, TitleIndex<"answered">> {
  if (strictKinds.length === 0 || answered.size === 0) return new Map();
  const key = answeredPolicyKey(ctx, strictKinds);
  let cache = answeredDupCaches.get(ctx.db);
  let needsReset = !cache || cache.policyKey !== key || cache.indexed.size > answered.size;
  if (!needsReset && cache) {
    for (const id of cache.indexed) {
      if (!answered.has(id)) {
        needsReset = true;
        break;
      }
    }
  }
  if (needsReset || !cache) {
    cache = { policyKey: key, strictSet: new Set(strictKinds), indexed: new Set(), byKind: new Map() };
    answeredDupCaches.set(ctx.db, cache);
  }
  const missing: string[] = [];
  for (const id of answered) if (!cache.indexed.has(id)) missing.push(id);
  if (missing.length > 0) {
    let activeById: Map<string, TaskRow> | null = null;
    if (activeTasks && activeTasks.length > 0) {
      activeById = new Map();
      for (const t of activeTasks) activeById.set(t.id, t);
    }
    const repoMeta = ctx.repo ? repoTaskMeta(ctx.repo) : null;
    const dbMissing: string[] = [];
    for (const id of missing) {
      const act = activeById?.get(id);
      if (act) {
        cache.indexed.add(id);
        if (cache.strictSet.has(act.kind) && !isSourcingTask(act)) addTextsToKindIndex(ctx, cache.byKind, act.kind, act.id, taskDuplicateTexts(ctx, act));
        continue;
      }
      const meta = repoMeta?.get(id);
      if (meta) {
        cache.indexed.add(id);
        if (cache.strictSet.has(meta.kind)) addTextsToKindIndex(ctx, cache.byKind, meta.kind, id, [meta.title]);
        continue;
      }
      if (!id.startsWith("TASK-")) {
        cache.indexed.add(id);
        continue;
      }
      dbMissing.push(id);
    }
    if (dbMissing.length > 0) {
      const missingJson = JSON.stringify(dbMissing);
      for (const r of readAll<{ id: string; kind: string; title: string; synthetic: number; subject: string | null }>(
        ctx.db,
        (sql) => sql`SELECT id, kind, title, synthetic, subject FROM tasks WHERE id IN (SELECT value FROM json_each(${missingJson})) AND kind IN ${sql.in(strictKinds)} ORDER BY id`,
      )) {
        if (!isSourcingTask(r)) addTextsToKindIndex(ctx, cache.byKind, r.kind, r.id, taskDuplicateTexts(ctx, r));
      }
      for (const id of dbMissing) cache.indexed.add(id);
    }
  }
  return cache.byKind;
}

/** All task kinds that can be settled by a single merged deliverable: `ANSWERABLE_KINDS` ∪ `single_answer_kinds`. */
export function answerableKinds(ctx: Ctx): string[] {
  return [...new Set([...ANSWERABLE_KINDS, ...singleAnswerKinds(ctx)])];
}

export interface Answer {
  /** Records on `main` that answer the task: graveyard `subject`, finding or coverage `task`, or a `lease` on it. */
  records: string[];
  /** Leases whose work is the answer: the records' leases, and leases of the task with a merged answer pull request. */
  leases: string[];
  /** When the answer merged: the earlier of the first merged pull request of those leases and the import's `task.answered`. */
  merged_at: string | null;
}

/**
 * The merged deliverables that answer a single-deliverable/question task (ADR 0037 amendment, dispatch-3), or null
 * when nothing does or the kind is not answerable. A record answers when it is on `main` and its `subject` or `task`
 * is the task ID or its `lease` is one of the task's leases; a lease of the task whose closing submission, finding
 * submission, or gate-linked pull request (`prs.lease`) is merged answers too.
 */
export function answerOf(ctx: Ctx, t: Pick<TaskRow, "id" | "kind">): Answer | null {
  if (!answerableKinds(ctx).includes(t.kind)) return null;
  const idx = ctx.repo ? answerIndex(ctx.repo) : null;
  const records = new Set<string>(idx?.byTask.get(t.id) ?? []);
  for (const { id, holder } of readAll<{ id: string; holder: number }>(ctx.db, (sql) => sql`SELECT id, holder FROM leases WHERE task = ${t.id}`)) {
    for (const r of idx?.byLease.get(id) ?? []) {
      if (idx && leaseRecordAnswers(idx, r, t.id, holder)) records.add(r);
    }
  }
  const leases = new Set<string>();
  for (const r of records) {
    const l = idx?.leaseOf.get(r);
    if (l) leases.add(l);
  }
  for (const { lease } of readAll<{ lease: string }>(
    ctx.db,
    (sql) => sql`SELECT DISTINCT s.lease FROM submissions s JOIN leases l ON l.id = s.lease JOIN prs p ON p.pr = s.pr
     WHERE l.task = ${t.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND p.state = 'merged'
     UNION
     SELECT DISTINCT p.lease AS lease FROM prs p JOIN leases l ON l.id = p.lease
     WHERE l.task = ${t.id} AND p.state = 'merged'`,
  )) leases.add(lease);
  if (records.size === 0 && leases.size === 0) return null;
  const list = [...leases];
  const prMerged = list.length
    ? readOne<{ m: string | null }>(
        ctx.db,
        (sql) => sql`SELECT MIN(m) AS m FROM (
           SELECT p.updated_at AS m FROM submissions s JOIN prs p ON p.pr = s.pr WHERE p.state = 'merged' AND s.lease IN ${sql.in(list)}
           UNION ALL
           SELECT p.updated_at AS m FROM prs p WHERE p.state = 'merged' AND p.lease IN ${sql.in(list)}
         )`,
      )?.m ?? null
    : null;
  const seen = readOne<{ at: string }>(
    ctx.db,
    (sql) => sql`SELECT at FROM audit WHERE object = ${t.id} AND op = 'task.answered' ORDER BY seq DESC LIMIT 1`,
  )?.at ?? null;
  const merged_at = prMerged && seen ? (prMerged < seen ? prMerged : seen) : (prMerged ?? seen);
  return { records: [...records].sort(), leases: list.sort(), merged_at };
}

/**
 * Whether an answerable task already has an open (unmerged) closing, finding, or lease-linked pull request.
 * Keeps next-task from re-dispatching remaining slots on a task whose answer is already waiting in the PR queue;
 * if that PR closes without merging, the task automatically returns to the queue.
 */
export function hasPendingAnswer(ctx: Ctx, t: Pick<TaskRow, "id" | "kind">): boolean {
  if (!answerableKinds(ctx).includes(t.kind)) return false;
  return !!readOne<{ n: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS n FROM submissions s
     JOIN leases l ON l.id = s.lease
     LEFT JOIN prs p ON p.pr = s.pr
     WHERE l.task = ${t.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') = 'open'
     LIMIT 1`,
  ) || !!readOne<{ n: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS n FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = ${t.id} AND p.state = 'open' LIMIT 1`,
  );
}

/**
 * Bulk lookup equivalent to `answerOf(ctx, t) !== null` and `hasPendingAnswer(ctx, t)` across all answerable tasks
 * (in-memory repo index + 2 PR/submission queries instead of 3*N queries in hot dispatch and import loops).
 */
export function answeredOrPendingTaskIds(ctx: Ctx): { answered: Set<string>; pending: Set<string> } {
  const answered = new Set<string>();
  const pending = new Set<string>();
  const idx = ctx.repo ? answerIndex(ctx.repo) : null;
  if (idx) {
    for (const tid of idx.byTask.keys()) answered.add(tid);
    if (idx.byLease.size > 0) {
      const leaseIdsJson = JSON.stringify([...idx.byLease.keys()]);
      for (const r of readAll<{ id: string; task: string; holder: number }>(
        ctx.db,
        (sql) => sql`SELECT id, task, holder FROM leases WHERE id IN (SELECT value FROM json_each(${leaseIdsJson}))`,
      )) {
        const recs = idx.byLease.get(r.id);
        if (!recs) continue;
        for (const rec of recs) {
          if (leaseRecordAnswers(idx, rec, r.task, r.holder)) { answered.add(r.task); break; }
        }
      }
    }
  }
  // Preserve node:sqlite's range error when reading an unsafe closing integer, even without a finding.
  const subRows = runSqlRead(
    ctx.db,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ task: string; pstate: string; closing: number; finding_id: string | null }>`SELECT l.task, COALESCE(p.state, 'open') AS pstate, s.closing, s.finding_id
       FROM submissions s
       JOIN leases l ON l.id = s.lease
       LEFT JOIN prs p ON p.pr = s.pr
       WHERE (s.closing = 1 OR s.finding_id IS NOT NULL
              OR (typeof(s.closing) = 'integer' AND s.closing NOT BETWEEN -9007199254740991 AND 9007199254740991))
         AND COALESCE(p.state, 'open') IN ('open', 'merged')`;
    }).pipe(
      Effect.mapError((error) => (SqlError.isSqlError(error) && error.reason.cause instanceof Error ? error.reason.cause : error)),
    ),
  );
  for (const r of subRows) {
    if (r.pstate === "merged" && (r.closing === 1 || r.finding_id !== null)) answered.add(r.task);
    else if (r.pstate === "open" && (r.closing === 1 || r.finding_id !== null)) pending.add(r.task);
  }
  for (const r of readAll<{ task: string; state: string }>(
    ctx.db,
    (sql) => sql`SELECT DISTINCT l.task, p.state FROM prs p JOIN leases l ON l.id = p.lease WHERE p.state IN ('open', 'merged')`,
  )) {
    if (r.state === "merged") answered.add(r.task);
    else pending.add(r.task);
  }
  return { answered, pending };
}

// ---- strict issue rule: one answer, one holder (ADR 0037 amendment "no duplicate work", dispatch-5) -------------

/** Why a task of a `dispatch.single_answer_kinds` kind is not issued now (`withheld`). */
export type Withheld = "answered" | "answer-in-review" | "in-progress";

/** `dispatch.single_answer_kinds`: kinds where one good answer settles the task. Absent or empty: the rule is off. */
export function singleAnswerKinds(ctx: Ctx): string[] {
  const v = ctx.policy.dispatch.single_answer_kinds;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * The strict issue rule (dispatch-5, owner direction 2026-12-13: only issue work that is new, never duplicative). A
 * task of a `dispatch.single_answer_kinds` kind is issued to nobody, by next-task or by a claim, while
 * - `answered`: an answer has merged (`answerOf`: repo record, merged closing/finding submission, or merged `prs.lease`);
 * - `answer-in-review`: an answer waits in an open pull request: one linked to a lease of the task as its closing or
 *   finding submission (a pull request the API has no record of yet counts as open, as in `hasPendingAnswer`), or one
 *   the gate recorded under a lease of the task (`prs.lease`) that is not linked yet;
 * - `in-progress`: someone holds an active lease on it (one holder at a time, whatever `slots` says).
 * Nothing is stored: each condition is read when a lease is about to be issued, so the task is offered again by itself
 * when the lease expires or is released without a submission, or the pull request closes unmerged. Review kinds are
 * never listed: they need several independent holders (quorum). Leases already active are not touched.
 */
export function withheld(
  ctx: Ctx,
  t: Pick<TaskRow, "id" | "kind"> & Partial<Pick<TaskRow, "synthetic" | "subject">>,
  opts: { excludeReservationHolder?: number; nowIso?: string } = {},
): Withheld | null {
  const nowIso = opts.nowIso ?? iso(ctx.now());
  const excludeHolder = opts.excludeReservationHolder ?? -1;
  const reservedByOther = readOne<{ x: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS x FROM lease_reservations
      WHERE task = ${t.id} AND state = 'pending' AND expires_at > ${nowIso}
        AND (${excludeHolder} < 0 OR holder != ${excludeHolder}) LIMIT 1`,
  );
  if (!singleAnswerKinds(ctx).includes(t.kind)) {
    return reservedByOther ? "in-progress" : null;
  }
  const row = t.synthetic !== undefined ? t : taskRow(ctx, t.id);
  if (isMisalignmentTask(row)) return null;
  if (answerOf(ctx, t) !== null) return "answered";
  if (readOne<{ x: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS x FROM leases l JOIN submissions s ON s.lease = l.id LEFT JOIN prs p ON p.pr = s.pr
     WHERE l.task = ${t.id} AND (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') = 'open' LIMIT 1`,
  ) || readOne<{ x: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS x FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = ${t.id} AND p.state = 'open' LIMIT 1`,
  )) return "answer-in-review";
  if (reservedByOther || readOne<{ x: number }>(
    ctx.db,
    (sql) => sql`SELECT 1 AS x FROM leases WHERE task = ${t.id} AND state = 'active' LIMIT 1`,
  )) return "in-progress";
  return null;
}

/**
 * `withheld` for every task at once, for the dispatch loop: the tasks with a merged answer, with an answer waiting in
 * an open pull request, and with an active holder (or a live 3-minute reservation).
 */
export function withheldSets(
  ctx: Ctx,
  pre?: { answered: Set<string>; pending: Set<string> },
): { answered: Set<string>; inReview: Set<string>; held: Set<string>; reserved: Set<string> } {
  const { answered, pending } = pre ?? answeredOrPendingTaskIds(ctx);
  const nowIso = iso(ctx.now());
  const held = new Set(readAll<{ task: string }>(ctx.db, (sql) => sql`SELECT DISTINCT task FROM leases WHERE state = 'active'`).map((r) => r.task));
  const reserved = new Set(
    readAll<{ task: string }>(
      ctx.db,
      (sql) => sql`SELECT DISTINCT task FROM lease_reservations WHERE state = 'pending' AND expires_at > ${nowIso}`,
    ).map((r) => r.task),
  );
  for (const tid of reserved) held.add(tid);
  return { answered, inReview: pending, held, reserved };
}

/** Direct human-asked swarm questions (`ASK-*#question` not produced by a `#sourcing` batch). */
export function isDirectAskedQuestion(ctx: Ctx, t: Pick<TaskRow, "synthetic" | "subject">): boolean {
  if (t.synthetic !== 1 || !t.subject?.endsWith("#question")) return false;
  const entryId = t.subject.slice(0, -"#question".length);
  const row = readOne<{ subject: string }>(
    ctx.db,
    (sql) => sql`SELECT subject FROM implementer_entries WHERE id = ${entryId} LIMIT 1`,
  );
  return !!row && !row.subject.startsWith("sourcing:");
}

/**
 * 2-hour `/leases/next`-only anti-snipe window on newly asked human questions (`policy/dispatch.yaml question_pick_delay_minutes`).
 * Returns `{ unlockAt, retryAfterSeconds }` while the question is still within its queue-only head start, or `null` once pickable.
 */
export function questionPickEmbargo(
  ctx: Ctx,
  t: Pick<TaskRow, "synthetic" | "subject" | "available_at">,
  now: Date = ctx.now(),
): { unlockAt: string; retryAfterSeconds: number } | null {
  const delayMin = Number((ctx.policy.dispatch as { question_pick_delay_minutes?: unknown }).question_pick_delay_minutes ?? 0);
  if (!(delayMin > 0) || !isDirectAskedQuestion(ctx, t)) return null;
  const availMs = Date.parse(t.available_at);
  if (!Number.isFinite(availMs)) return null;
  const unlockMs = availMs + delayMin * MIN;
  if (now.getTime() >= unlockMs) return null;
  return {
    unlockAt: iso(new Date(unlockMs)),
    retryAfterSeconds: Math.max(1, Math.ceil((unlockMs - now.getTime()) / 1000)),
  };
}

/** The retire rule of a task's latest `task.state` entry if it was retired as answered, or null otherwise. */
function lastAnsweredRetireRule(ctx: Ctx, taskId: string): string | null {
  const row = readOne<{ reason: string | null; data: string | null }>(
    ctx.db,
    (sql) => sql`SELECT reason, data FROM audit WHERE object = ${taskId} AND op = 'task.state' ORDER BY seq DESC LIMIT 1`,
  );
  if (row?.reason !== ANSWERED_RETIRED) return null;
  return parseJson<{ rule?: string }>(row.data ?? "{}", {}).rule ?? "answered-merged";
}

/** Whether the task's last recorded state change is its retirement as answered (so a revert of the answer reopens it). */
export function retiredAsAnswered(ctx: Ctx, taskId: string): boolean {
  return lastAnsweredRetireRule(ctx, taskId) !== null;
}

function retireAfter(ctx: Ctx): number {
  const raw = ctx.policy.dispatch.answered_retire_after;
  if (raw === undefined || raw === null) return ANSWERED_RETIRE_AFTER_DEFAULT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : ANSWERED_RETIRE_AFTER_DEFAULT;
}

/** Retire rule (audit `task.state` data) of a question closed because enough people found it already answered elsewhere. */
export const ALREADY_REPORTED_UNLINKED = "already-reported-unlinked";

/**
 * `dispatch.already_reported_retire_after`: how many different people must release an unanswered question as
 * already-reported before it is closed (issue 5301). Absent, 0 or not a positive integer: the rule is off.
 */
export function alreadyReportedRetireAfter(ctx: Ctx): number {
  const n = Number(ctx.policy.dispatch.already_reported_retire_after);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * Why an open question with no answer linked to it is retired now, or null (issue 5301). The answered check is keyed
 * on the task ID (`answerIndex`), so a question answered by a record that names another task, or no task, stays
 * unanswered for the API: every person who is handed it finds the answer on `main` and releases it as
 * already-reported, and `no_reoffer_release_reasons` spares only that person the repeat. Once
 * `dispatch.already_reported_retire_after` different people have said so, the task is closed. Only `ANSWERABLE_KINDS`
 * (questions), never a question-sourcing task (it has its own rule, `replenish.close_after_declined`), and never
 * while someone holds the task or an answer to it waits in an open pull request: that work is let finish, and the
 * next release or import checks again. Releases from before the task was last reopened (`answer-reverted`) do not
 * count: they were about an answer that has since left `main`.
 */
function unlinkedRetireRule(ctx: Ctx, t: TaskRow): { rule: string; already_reported_by: number; leases: string[] } | null {
  const target = alreadyReportedRetireAfter(ctx);
  if (target === 0 || !ANSWERABLE_KINDS.includes(t.kind) || isSourcingTask(t)) return null;
  const reopened = readOne<{ at: string }>(
    ctx.db,
    (sql) => sql`SELECT at FROM audit WHERE object = ${t.id} AND op = 'task.state' AND reason = ${ANSWER_REVERTED} ORDER BY seq DESC LIMIT 1`,
  )?.at ?? "";
  const rows = readAll<{ id: string; holder: number }>(
    ctx.db,
    (sql) => sql`SELECT id, holder FROM leases WHERE task = ${t.id} AND state = 'released' AND release_reason = 'already-reported' AND COALESCE(ended_at, '') > ${reopened} ORDER BY issued_at, id`,
  );
  const people = new Set(rows.map((r) => r.holder));
  if (people.size < target) return null;
  if (readOne<{ x: number }>(ctx.db, (sql) => sql`SELECT 1 AS x FROM leases WHERE task = ${t.id} AND state = 'active' LIMIT 1`)) return null;
  if (hasPendingAnswer(ctx, t) || readOne<{ x: number }>(ctx.db, (sql) => sql`SELECT 1 AS x FROM leases l JOIN prs p ON p.lease = l.id WHERE l.task = ${t.id} AND p.state = 'open' LIMIT 1`)) return null;
  return { rule: ALREADY_REPORTED_UNLINKED, already_reported_by: people.size, leases: rows.map((r) => r.id) };
}

/**
 * Why an answered open task is retired now, or null: immediately when `dispatch.answered_retire_after` is 0, once
 * at least `dispatch.answered_retire_after` distinct people released it as already-reported after the answer merged,
 * or when every slot but the answering ones was last released as already-reported.
 */
function retireRule(ctx: Ctx, t: TaskRow, ans: Answer): { rule: string; already_reported_by: number } | null {
  const target = retireAfter(ctx);
  if (target === 0) return { rule: "answered-merged", already_reported_by: 0 };
  const rows = readAll<{ id: string; slot: number; holder: number; state: string; release_reason: string | null; ended_at: string | null }>(
    ctx.db,
    (sql) => sql`SELECT id, slot, holder, state, release_reason, ended_at FROM leases WHERE task = ${t.id} ORDER BY issued_at, id`,
  );
  const reported = (r: (typeof rows)[number]) => r.state === "released" && r.release_reason === "already-reported";
  const since = ans.merged_at;
  const after = new Set(rows.filter((r) => reported(r) && since !== null && (r.ended_at ?? "") > since).map((r) => r.holder));
  if (after.size >= target) return { rule: "already-reported-after-answer", already_reported_by: after.size };
  if (t.slots <= 0) return null;
  const answering = new Set(rows.filter((r) => r.state === "fulfilled" || ans.leases.includes(r.id)).map((r) => r.slot));
  const last = new Map<number, (typeof rows)[number]>();
  for (const r of rows) last.set(r.slot, r);
  const others: number[] = [];
  for (let s = 1; s <= t.slots; s++) if (!answering.has(s)) others.push(s);
  if (others.length > 0 && others.every((s) => { const r = last.get(s); return r !== undefined && reported(r); })) {
    return { rule: "other-slots-already-reported", already_reported_by: after.size };
  }
  return null;
}

/**
 * Retire an answered task, or reopen one whose answer left `main` (ADR 0037 amendment, dispatch-3). Only `base_state`
 * moves (open → done, audit `task.state` reason `answered-retired`; back with `answer-reverted`): leases already
 * active on the task are not touched and may still heartbeat, submit and be credited. Returns what changed.
 */
export function settleAnswered(
  ctx: Ctx,
  taskId: string,
  requestId: string,
  actor: string,
  opts: { duplicateMatch?: string | null } = {},
): "retired" | "reopened" | null {
  const t = taskRow(ctx, taskId);
  if (!t || !answerableKinds(ctx).includes(t.kind) || isMisalignmentTask(t)) return null;
  const ans = answerOf(ctx, t);
  if (ans) noteAnsweredDuplicate(ctx, t);
  const now = iso(ctx.now());
  if (t.base_state === "done") {
    const ruleUsed = lastAnsweredRetireRule(ctx, t.id);
    if (!ruleUsed || ans) return null;
    if (ruleUsed === "duplicate-answered") {
      // Only reopen a duplicate-answered task when the caller (import) verified no matching record/task remains.
      if (opts.duplicateMatch !== null) return null;
    }
    // Closed on what people reported, not on a linked answer: there is no answer whose absence could reopen it.
    if (ruleUsed === ALREADY_REPORTED_UNLINKED) return null;
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'open' WHERE id = ${t.id}`);
    answeredDupCaches.delete(ctx.db);
    appendAudit(ctx.db, { at: now, actor, op: "task.state", object: t.id, prior_state: "done", new_state: "open", request_id: requestId, reason: ANSWER_REVERTED });
    return "reopened";
  }
  if (t.base_state !== "open") return null;
  if (!ans) {
    const unlinked = unlinkedRetireRule(ctx, t);
    if (!unlinked) return null;
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
    appendAudit(ctx.db, {
      at: now, actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: ANSWERED_RETIRED,
      data: { rule: unlinked.rule, already_reported_by: unlinked.already_reported_by, retire_after: alreadyReportedRetireAfter(ctx), released_leases: unlinked.leases },
    });
    return "retired";
  }
  const why = retireRule(ctx, t, ans);
  if (!why) return null;
  writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
  appendAudit(ctx.db, {
    at: now, actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId, reason: ANSWERED_RETIRED,
    data: { rule: why.rule, already_reported_by: why.already_reported_by, retire_after: retireAfter(ctx), answers: ans.records, leases: ans.leases, answered_at: ans.merged_at },
  });
  return "retired";
}

/**
 * On every import: record when an answerable task becomes answered or unanswered (audit `task.answered` /
 * `task.unanswered`; the latest `task.answered` bounds the answer time), retire or reopen it, and retire any open
 * `single_answer_kinds` task (with no active lease and no open PR) whose title semantically duplicates an
 * already-merged graveyard/finding record or already-answered task.
 */
function settleAnsweredTasks(ctx: Ctx, requestId: string, actor: string): void {
  const ak = answerableKinds(ctx);
  if (ak.length === 0) return;
  const { answered, pending } = answeredOrPendingTaskIds(ctx);
  const lastOp = new Map<string, string>();
  for (const r of readAll<{ object: string; op: string }>(
    ctx.db,
    (sql) => sql`SELECT object, op FROM audit WHERE op IN ('task.answered', 'task.unanswered') ORDER BY seq`,
  )) {
    lastOp.set(r.object, r.op);
  }
  const tasks = readAll<TaskRow>(
    ctx.db,
    (sql) => sql`SELECT * FROM tasks WHERE kind IN ${sql.in(ak)} AND base_state IN ('open', 'done') ORDER BY id`,
  );
  for (const t of tasks) {
    const last = lastOp.get(t.id);
    const hasAns = answered.has(t.id);
    if (!hasAns && last !== "task.answered" && t.base_state === "open") continue;
    // Settled and unchanged: answered, recorded as answered and already retired. Nothing below would write for it,
    // and reading its answer again costs several queries per task. With thousands of answered questions this loop
    // was the longest part of every import, and the import holds the event loop (2026-12-14: requests waited
    // seconds on each content sync).
    if (hasAns && last === "task.answered" && t.base_state === "done") continue;
    const ans = hasAns ? answerOf(ctx, t) : null;
    if (ans && last !== "task.answered") {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.answered", object: t.id, new_state: "answered", request_id: requestId, data: { answers: ans.records, leases: ans.leases } });
    } else if (!ans && last === "task.answered") {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor, op: "task.unanswered", object: t.id, new_state: "unanswered", request_id: requestId });
    }
    const moved = settleAnswered(ctx, t.id, requestId, actor);
    if (moved === "retired") t.base_state = "done";
    else if (moved === "reopened") t.base_state = "open";
  }
  // Questions enough people released as already-reported with no answer linked to them (issue 5301). One grouped
  // query finds them, so the release history from before this rule counts at the first import after the release.
  const unlinkedAfter = alreadyReportedRetireAfter(ctx);
  if (unlinkedAfter > 0) {
    const reported = new Set(readAll<{ task: string }>(
      ctx.db,
      (sql) => sql`SELECT task FROM leases WHERE state = 'released' AND release_reason = 'already-reported' GROUP BY task HAVING COUNT(DISTINCT holder) >= ${unlinkedAfter}`,
    ).map((r) => r.task));
    for (const t of tasks) {
      if (t.base_state !== "open" || answered.has(t.id) || !reported.has(t.id)) continue;
      if (settleAnswered(ctx, t.id, requestId, actor) === "retired") t.base_state = "done";
    }
  }
  // Semantic duplicate retirement for single_answer_kinds, strictly scoped by task kind so deliverables of one kind
  // (e.g. lead-research / findings / graveyard) never retire open tasks of another kind (e.g. proof-new, explainer-module).
  const strictList = singleAnswerKinds(ctx);
  const strictSet = new Set(strictList);
  if (strictSet.size === 0) return;
  const dupByKind = new Map<string, TitleIndex>();
  const idxFor = (kind: string): TitleIndex => {
    let idx = dupByKind.get(kind);
    if (!idx) {
      idx = new TitleIndex(ctx.policy);
      dupByKind.set(kind, idx);
    }
    return idx;
  };
  const kindHasPath = (kind: string, prefix: string): boolean =>
    (ctx.policy.paths.kinds[kind] ?? []).some((p) => p.startsWith(prefix));
  const grvKinds = strictList.filter((k) => kindHasPath(k, "graveyard/"));
  const fndKinds = strictList.filter((k) => kindHasPath(k, "findings/"));
  if (ctx.repo) {
    if (grvKinds.length > 0) {
      for (const g of ctx.repo.graveyard) {
        if (typeof g.data.id === "string" && typeof g.data.title === "string") {
          for (const k of grvKinds) idxFor(k).add(g.data.id, g.data.title);
        }
      }
    }
    if (fndKinds.length > 0) {
      for (const b of ctx.repo.findings) {
        if (b.withdrawal) continue;
        if (typeof b.finding.data.id === "string") {
          for (const k of fndKinds) {
            if (typeof b.finding.data.title === "string") idxFor(k).add(b.finding.data.id, b.finding.data.title);
            if (typeof b.finding.data.claim === "string") idxFor(k).add(b.finding.data.id, b.finding.data.claim);
          }
        }
      }
    }
  }
  for (const t of tasks) {
    if (answered.has(t.id) && strictSet.has(t.kind) && !isSourcingTask(t)) {
      const kIdx = idxFor(t.kind);
      for (const text of taskDuplicateTexts(ctx, t)) kIdx.add(t.id, text);
    }
  }
  const held = new Set(readAll<{ task: string }>(ctx.db, (sql) => sql`SELECT DISTINCT task FROM leases WHERE state = 'active'`).map((r) => r.task));
  const now = iso(ctx.now());
  for (const t of tasks) {
    if (!strictSet.has(t.kind)) continue;
    if (isSourcingTask(t)) continue;
    const kindIdx = dupByKind.get(t.kind);
    const texts = taskDuplicateTexts(ctx, t);
    if (t.base_state === "done") {
      if (answered.has(t.id)) continue;
      if (lastAnsweredRetireRule(ctx, t.id) !== "duplicate-answered") continue;
      const hit = kindIdx?.matchAny(texts, t.id) ?? null;
      if (!hit) settleAnswered(ctx, t.id, requestId, actor, { duplicateMatch: null });
      continue;
    }
    if (t.base_state !== "open" || answered.has(t.id) || held.has(t.id) || pending.has(t.id)) continue;
    const hit = kindIdx?.matchAny(texts, t.id) ?? null;
    if (!hit) continue;
    writeSql(ctx.db, (sql) => sql`UPDATE tasks SET base_state = 'done' WHERE id = ${t.id}`);
    appendAudit(ctx.db, {
      at: now, actor, op: "task.state", object: t.id, prior_state: "open", new_state: "done", request_id: requestId,
      reason: ANSWERED_RETIRED, data: { rule: "duplicate-answered", matched_id: hit.id },
    });
    t.base_state = "done";
  }
  warmAnsweredDuplicateCache(ctx, strictList, tasks, answered);
}

const SUPPORT_V = new Set(["valid", "valid-narrower"]);
const REFUTE_V = new Set(["invalid", "not-reproducible", "out-of-scope"]);

/**
 * Matched reviews from the decided outcome, on every import (ADR 0032). Before this, matched was only ever set by a
 * `review.result` event that nothing sent, so matched_reviews stayed 0 and T3 was unreachable. A review matches when
 * its verdict points the same way as the outcome. An explicit review.result (matched already set) is never overridden.
 */
export function markMatched(ctx: Ctx, subject: string, side: "support" | "refute" | "duplicate" | null, reviews: { reviewer: number; verdict: string | undefined }[]): void {
  if (!side) return;
  for (const r of reviews) {
    const v = String(r.verdict ?? "");
    const m = side === "support" ? SUPPORT_V.has(v) : side === "refute" ? REFUTE_V.has(v) : v === "duplicate-of";
    const matchedVal = m ? 1 : 0;
    writeSql(ctx.db, (sql) => sql`UPDATE review_history SET matched = ${matchedVal} WHERE reviewer = ${r.reviewer} AND subject = ${subject} AND matched IS NULL`);
  }
}

export { refreshAllTiers } from "./people.ts";

export function recordReviewHistory(ctx: Ctx, reviewer: number | undefined, authors: number[], subject: string, at: string, source: string, matched: number | null = null): void {
  if (typeof reviewer !== "number") return;
  for (const a of authors) {
    if (a === reviewer) continue;
    writeSql(ctx.db, (sql) => sql`INSERT OR IGNORE INTO review_history (reviewer, author, subject, at, matched, source) VALUES (${reviewer}, ${a}, ${subject}, ${at}, ${matched}, ${source})`);
  }
}

/** Give synthetic questions and follow-ups safe task labels, including rows stored before the boundary fix. */
export function taskDisplayTitle(t: Pick<TaskRow, "synthetic" | "kind" | "subject" | "title">): string {
  if (t.synthetic && t.kind === "lead-research") {
    const ask = /^(ASK-\d+)#question$/.exec(t.subject ?? "");
    if (ask) return `Question: ${ask[1]}`;
    const focus = /^(IMN-\d+)#focus$/.exec(t.subject ?? "");
    if (focus) return `Implementer focus: ${focus[1]}`;
    if (LEAD_AUTO_ID.test(t.subject ?? "")) return `Follow-up: ${t.subject}`;
  }
  return t.title;
}

const TaskSummary = Schema.Struct({
  id: Schema.String, base_state: Schema.String, slots: Schema.Int, flagged: Schema.Int, backlog: Schema.Int,
});
const SnapshotTaskRow = Schema.Struct({
  ...TaskSummary.fields,
  kind: Schema.String, title: Schema.String, skill_track: Schema.String,
  min_tier: Schema.String, priority: Schema.Union([Schema.Finite, Schema.String]), targets: Schema.String, synthetic: Schema.Int, subject: Schema.NullOr(Schema.String),
});
const CatalogRow = Schema.Struct({
  ...SnapshotTaskRow.fields, priority: Schema.Finite,
  tools: Schema.String, points_basis: Schema.String, baseline: Schema.String,
  available_at: Schema.String, path: Schema.NullOr(Schema.String),
});

// Preserve SQLite text drift until the response schema checks the filtered catalog.
const PublicCatalogRow = Schema.Struct({
  ...CatalogRow.fields, slots: PublicTaskSlots, priority: SnapshotTaskRow.fields.priority,
});

interface Occupancy {
  counts: SlotCounts;
  holders: readonly { holder: number; id: string; login: string | null }[];
}

function taskOccupancy(ctx: Ctx, t: Pick<typeof PublicCatalogRow.Type, keyof typeof TaskSummary.fields>, pre?: Occupancy) {
  // Without a preloaded read, apply the same deadline rule as `readOccupancy` and the board (issue 13279).
  const now = pre ? "" : iso(ctx.now());
  const live = pre ? undefined : readOne<{ a: number | null; f: number | null }>(
    ctx.db,
    (sql) => sql`SELECT SUM(CASE WHEN ${sql.literal(LIVE_LEASE_SQL)} THEN 1 ELSE 0 END) AS a, SUM(CASE WHEN l.state = 'fulfilled' THEN 1 ELSE 0 END) AS f
     FROM leases l, (SELECT ${now} AS now) clock WHERE l.task = ${t.id}`,
  );
  const counts = pre?.counts ?? { active: live?.a ?? 0, fulfilled: live?.f ?? 0 };
  const holders = pre?.holders ?? readAll<{ holder: number; id: string; login: string | null }>(
    ctx.db,
    (sql) => sql`SELECT l.holder, l.id, p.login FROM leases l JOIN (SELECT ${now} AS now) clock LEFT JOIN people p ON p.id = l.holder
     WHERE l.task = ${t.id} AND ${sql.literal(LIVE_LEASE_SQL)} ORDER BY l.slot`,
  );
  // Active task window (ADR 0041): an open task waiting in the backlog is shown as `backlog`, not `open`: it cannot be
  // claimed yet. Never while the window is off.
  const waiting = isBacklogged(ctx, t);
  return {
    state: waiting ? "backlog" : liveState(ctx, t, counts),
    slots: t.slots,
    active: counts.active,
    fulfilled: counts.fulfilled,
    holders: holders.map((h) => ({ id: h.holder, login: h.login ?? "", lease: h.id })),
    flagged: t.flagged === 1,
  };
}

export type PublicWithheld = Withheld | "guardrail-held";

export function taskPublic(
  ctx: Ctx,
  t: typeof PublicCatalogRow.Type,
  pre?: Occupancy,
  strict?: { strictSet: ReadonlySet<string>; sets: { answered: Set<string>; inReview: Set<string>; held: Set<string> } } | null,
  guardrailHeld?: ReadonlySet<string>,
) {
  const { state, ...occupancy } = taskOccupancy(ctx, t, pre);
  let withheldReason: PublicWithheld | null = null;
  if (state === "open" && !isMisalignmentTask(t)) {
    if (strict) {
      if (strict.strictSet.has(t.kind)) {
        withheldReason = strict.sets.answered.has(t.id)
          ? "answered"
          : strict.sets.inReview.has(t.id)
            ? "answer-in-review"
            : strict.sets.held.has(t.id)
              ? "in-progress"
              : null;
      }
    } else {
      withheldReason = withheld(ctx, t);
    }
  }
  if (state === "open" && !withheldReason && (guardrailHeld ? guardrailHeld.has(t.id) : isGuardrailHeld(ctx, t.id))) {
    withheldReason = "guardrail-held";
  }
  return {
    id: t.id,
    kind: t.kind,
    title: taskDisplayTitle(t),
    state,
    ...(state === "backlog" ? { backlog: true as const } : {}),
    ...(withheldReason ? { withheld: withheldReason } : {}),
    ...occupancy,
    skill_track: t.skill_track,
    min_tier: t.min_tier,
    tools_needed: parseJson<string[]>(t.tools, []),
    priority: t.priority,
    points_basis: t.points_basis,
    targets: parseJson<string[]>(t.targets, []),
    baseline: t.baseline,
    synthetic: t.synthetic === 1,
    subject: t.subject,
    available_at: t.available_at,
    path: t.path,
  };
}

const decodeCatalog = decodeSqlRows(CatalogRow);
const decodePublicCatalog = decodeSqlRows(PublicCatalogRow);
const catalogColumns = Object.keys(CatalogRow.fields).join(", ");
const decodeSummaries = decodeSqlRows(SnapshotTaskRow);
const summaryColumns = Object.keys(SnapshotTaskRow.fields).join(", ");
const decodeMerged = decodeSqlRows(Schema.Struct({ task: Schema.String, n: Schema.Int }));
const Holder = Schema.Struct({ task: Schema.String, holder: Schema.Int, id: Schema.String, login: Schema.NullOr(Schema.String) });
const decodeHolders = decodeSqlRows(Holder);

const readMergedSlots = Effect.fn("Tasks.mergedSlots")(function* (id?: string) {
  const sql = yield* SqlClient.SqlClient;
  const filter = id === undefined ? sql.literal("") : sql`AND l.task = ${id}`;
  const rows = yield* sql`SELECT l.task, COUNT(*) AS n FROM leases l
    WHERE ${sql.literal(MERGED_LEASE_SQL)} ${filter} GROUP BY l.task`;
  return new Map((yield* decodeMerged(rows)).map((r) => [r.task, r.n]));
});

/** Only tasks with at least one merged fulfilled lease appear in this map. */
export function allMergedSlots(ctx: Ctx): Map<string, number> {
  return runSqlRead(ctx.db, readMergedSlots());
}

const OccupancyCountRow = Schema.Struct({ task: Schema.String, a: Schema.Int, f: Schema.Int, m: Schema.Int });
const decodeOccupancyCounts = decodeSqlRows(OccupancyCountRow);
const WithheldQueryRow = Schema.Struct({ tag: Schema.String, task: Schema.String, extra: Schema.String });
const decodeWithheldRows = decodeSqlRows(WithheldQueryRow);

const readOccupancy = Effect.fn("Tasks.occupancy")(function* (now: string, id?: string) {
  const sql = yield* SqlClient.SqlClient;
  // One timestamp for counts and holders, and the board's deadline rule for both (issue 13279).
  const taskFilter = id === undefined ? sql.literal("") : sql`AND l.task = ${id}`;
  const countRows = yield* decodeOccupancyCounts(yield* sql`SELECT l.task AS task,
    SUM(CASE WHEN ${sql.literal(LIVE_LEASE_SQL)} THEN 1 ELSE 0 END) AS a,
    SUM(CASE WHEN l.state = 'fulfilled' THEN 1 ELSE 0 END) AS f,
    SUM(CASE WHEN ${sql.literal(MERGED_LEASE_SQL)} THEN 1 ELSE 0 END) AS m
    FROM leases l, (SELECT ${now} AS now) clock
    WHERE l.state IN ('active', 'fulfilled') ${taskFilter} GROUP BY l.task`);
  const countsByTask = new Map<string, SlotCounts>();
  for (const r of countRows) countsByTask.set(r.task, { active: r.a, fulfilled: r.f, merged: r.m });
  const holders = yield* decodeHolders(yield* sql`SELECT l.task, l.holder, l.id, p.login FROM leases l
    JOIN (SELECT ${now} AS now) clock LEFT JOIN people p ON p.id = l.holder
    WHERE ${sql.literal(LIVE_LEASE_SQL)} ${taskFilter} ORDER BY l.task, l.slot`);
  const holdersMap = new Map<string, (typeof Holder.Type)[]>();
  for (const h of holders) {
    let arr = holdersMap.get(h.task);
    if (!arr) { arr = []; holdersMap.set(h.task, arr); }
    arr.push(h);
  }
  const zero: SlotCounts = { active: 0, fulfilled: 0, merged: 0 };
  return (task: string): Occupancy => ({
    counts: countsByTask.get(task) ?? zero,
    holders: holdersMap.get(task) ?? [],
  });
});

const readCatalogWithheldSets = Effect.fn("Tasks.catalogWithheld")(function* (ctx: Ctx, guardrailPol?: GuardrailPolicy) {
  const sql = yield* SqlClient.SqlClient;
  const answered = new Set<string>();
  const inReview = new Set<string>();
  const held = new Set<string>();
  const idx = ctx.repo ? answerIndex(ctx.repo) : null;
  if (idx) {
    for (const tid of idx.byTask.keys()) answered.add(tid);
  }
  const nowIso = iso(ctx.now());
  const needLeases = Boolean(idx && idx.byLease.size > 0);
  const leaseIdsJson = needLeases && idx ? JSON.stringify([...idx.byLease.keys()]) : "[]";
  const leaseUnion = needLeases
    ? sql`UNION ALL SELECT 'lease' AS tag, task, id AS extra FROM leases WHERE id IN (SELECT value FROM json_each(${leaseIdsJson}))`
    : sql.literal("");
  const needGuardrail = Boolean(guardrailPol && guardrailPol.hold_after_releases > 0);
  const guardrailUnion = needGuardrail
    ? sql`UNION ALL SELECT 'guardrail' AS tag, l.task AS task,
        json_object('holder', l.holder, 'agent', l.agent, 'probation_started', p.probation_started, 'suspended_reason', p.suspended_reason) AS extra
        FROM leases l LEFT JOIN people p ON p.id = l.holder
        WHERE l.state = 'released' AND l.release_reason = ${GUARDRAIL_REASON}`
    : sql.literal("");
  const rows = yield* decodeWithheldRows(yield* sql`
    SELECT 'held' AS tag, task, '' AS extra FROM leases WHERE state = 'active'
    UNION ALL
    SELECT 'held' AS tag, task, '' AS extra FROM lease_reservations WHERE state = 'pending' AND expires_at > ${nowIso}
    UNION ALL
    SELECT CASE WHEN COALESCE(p.state, 'open') = 'merged' THEN 'answered' ELSE 'pending' END AS tag, l.task AS task, '' AS extra
      FROM submissions s JOIN leases l ON l.id = s.lease LEFT JOIN prs p ON p.pr = s.pr
      WHERE (s.closing = 1 OR s.finding_id IS NOT NULL) AND COALESCE(p.state, 'open') IN ('open', 'merged')
    UNION ALL
    SELECT CASE WHEN p.state = 'merged' THEN 'answered' ELSE 'pending' END AS tag, l.task AS task, '' AS extra
      FROM prs p JOIN leases l ON l.id = p.lease WHERE p.state IN ('open', 'merged')
    ${leaseUnion}
    ${guardrailUnion}`);
  const guardrailReleases: GuardrailReleaseHolderRow[] = [];
  for (const r of rows) {
    if (r.tag === "held") held.add(r.task);
    else if (r.tag === "answered") answered.add(r.task);
    else if (r.tag === "pending") inReview.add(r.task);
    else if (r.tag === "lease" && idx) {
      const recs = idx.byLease.get(r.extra);
      if (!recs) continue;
      for (const rec of recs) {
        const explicit = idx.taskOf.get(rec);
        if (!explicit || explicit === r.task) { answered.add(r.task); break; }
      }
    } else if (r.tag === "guardrail") {
      const parsed = parseJson<Omit<GuardrailReleaseHolderRow, "task"> | null>(r.extra, null);
      if (parsed) guardrailReleases.push({ task: r.task, ...parsed });
    }
  }
  const guardrailHeld = guardrailPol ? heldTaskIdsFromReleases(guardrailPol, guardrailReleases) : new Set<string>();
  return { answered, inReview, held, guardrailHeld };
});

/** Bound the public snapshot at the SQL query; exports include the whole backlog. */
function backlogFilter(ctx: Ctx, includeBacklog: boolean) {
  return !includeBacklog && taskWindow(ctx).enabled ? "WHERE NOT (base_state = 'open' AND backlog = 1)" : "";
}

/** Detail uses the same projection with an indexed predicate on each of the four reads. */
export const readTaskCatalog = Effect.fn("Tasks.catalog")(function* (ctx: Ctx, id?: string, mode: "strict" | "public" = "strict", includeBacklog = true, researchBlockers?: readonly string[]) {
  const sql = yield* SqlClient.SqlClient;
  // Bound scheduled reads to the active question window and tasks with repeated blockers.
  const filter = researchBlockers !== undefined
    ? sql`WHERE base_state = 'open' AND (${taskWindow(ctx).enabled ? 1 : 0} = 0 OR backlog = 0)
        AND (kind = 'lead-research' OR id IN (SELECT value FROM json_each(${JSON.stringify(researchBlockers)})))`
    : id === undefined ? sql.literal(backlogFilter(ctx, includeBacklog)) : sql`WHERE id = ${id}`;
  const rows = yield* sql`SELECT ${sql.literal(catalogColumns)} FROM tasks ${filter} ORDER BY id`;
  const tasks = yield* (mode === "public" ? decodePublicCatalog : decodeCatalog)(rows);
  if (!tasks.length) return [];
  const occupancy = yield* readOccupancy(iso(ctx.now()), id);
  const strictList = id === undefined ? singleAnswerKinds(ctx) : [];
  const pol = id === undefined ? guardrailPolicy(ctx) : null;
  let strict: { strictSet: ReadonlySet<string>; sets: { answered: Set<string>; inReview: Set<string>; held: Set<string> } } | null = null;
  let guardrailHeld: Set<string> | undefined;
  if (id === undefined && pol) {
    if (strictList.length > 0) {
      const sets = yield* readCatalogWithheldSets(ctx, pol);
      strict = { strictSet: new Set(strictList), sets };
      guardrailHeld = sets.guardrailHeld;
    } else {
      guardrailHeld = new Set<string>();
      if (pol.hold_after_releases > 0) {
        const releaseRows = yield* sql<GuardrailReleaseHolderRow>`
          SELECT l.task, l.holder, l.agent, p.probation_started, p.suspended_reason
          FROM leases l
          LEFT JOIN people p ON p.id = l.holder
          WHERE l.state = 'released' AND l.release_reason = ${GUARDRAIL_REASON}`;
        for (const tid of heldTaskIdsFromReleases(pol, releaseRows)) guardrailHeld.add(tid);
      }
    }
    if (pol.heldFrom) {
      for (const t of tasks) {
        if (isMisalignmentTask(t)) guardrailHeld.add(t.id);
      }
    }
  }
  return tasks.map((t) => taskPublic(ctx, t, occupancy(t.id), strict, guardrailHeld));
});

/** Only generated tasks need board labels in the snapshot; the site reads other labels from task files. */
export const readTaskSummaries = Effect.fn("Tasks.summaries")(function* (ctx: Ctx, includeBacklog = false) {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* decodeSummaries(yield* sql`SELECT ${sql.literal(summaryColumns)} FROM tasks
    ${sql.literal(backlogFilter(ctx, includeBacklog))} ORDER BY id`);
  const occupancy = yield* readOccupancy(iso(ctx.now()));
  return tasks.map((t) => {
    const summary = { id: t.id, ...taskOccupancy(ctx, t, occupancy(t.id)) };
    if (t.synthetic !== 1) return summary;
    const targets = parseJson<string[]>(t.targets, []);
    return {
      ...summary, title: taskDisplayTitle(t), kind: t.kind, min_tier: t.min_tier,
      ...(t.skill_track !== "general" && { skill_track: t.skill_track }),
      ...(targets.length > 0 && { targets }),
      ...(t.priority !== 0 && { priority: t.priority }),
    };
  });
});

/** Synchronous task catalog, including the caller's uncommitted changes. */
export function allTasksPublic(ctx: Ctx, opts: { backlog?: boolean } = {}) {
  return runSqlRead(ctx.db, readTaskCatalog(ctx, undefined, "public", opts.backlog !== false));
}
