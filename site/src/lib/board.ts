// The task board's view model (UX audit, KICKOFF19 section 5): one column per task state, at most COLUMN_CAP cards
// in a column with a "Show all N" link to the state's facet page, and a one-line stub for a state with no tasks.
// Pure functions over task rows (types only from data.ts), so the cap is unit-tested without loading the repo.
import { TASK_STATES, type SnapshotTaskLive, type TaskState } from "@shrincs/checker";
import type { TaskRow } from "./data.ts";
import { plural } from "./format.ts";

/** Cards shown in one board column before the rest moves behind "Show all N". */
export const COLUMN_CAP = 20;

/**
 * The cap for this build. BOARD_COLUMN_CAP (a whole number above zero) overrides the default; the e2e suite builds
 * a second copy of the board with a cap of 1, because the fixture tree has too few tasks to reach 20.
 */
export function columnCap(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.BOARD_COLUMN_CAP);
  return Number.isInteger(n) && n > 0 ? n : COLUMN_CAP;
}

export type BoardFacet = "kind" | "track" | "state";
export const BOARD_FACETS: Readonly<Record<BoardFacet, string>> = { kind: "Kind", track: "Track", state: "State" };

/** The facet page that lists every task with this kind, track or state as a table. */
export function facetHref(facet: BoardFacet, value: string): string {
  return `/board/${facet}/${value}/`;
}

/** The tasks a facet page lists, in board order. */
export function facetRows<T extends Pick<TaskRow, "kind" | "track" | "state">>(rows: readonly T[], facet: BoardFacet, value: string): T[] {
  return rows.filter((t) => (facet === "kind" ? t.kind : facet === "track" ? t.track : t.state) === value);
}

export interface BoardColumn<T> {
  state: TaskState;
  /** Every task in this state. */
  total: number;
  /** The cards the board shows: the first `cap` in board order. */
  shown: T[];
  /** Where "Show all N" goes; null when the column shows all of its tasks. */
  moreHref: string | null;
}

/** One column per task state, in protocol order. A state with no tasks comes back with total 0 (the board prints a stub). */
/**
 * The ledger event of one finished re-check in Schnitzel's graveyard cross-check mission, the misalignment hunt
 * (api/src/graveyard-mission.ts): one merged graveyard record re-read for a problem it missed, 25 centipoints. A record
 * it flags becomes a MIS- record with a five-slot "MISALIGNMENT cross-check" task, which is a board task like any other.
 */
export const CROSS_CHECK_EVENT = "graveyard-mission-check";

/**
 * Graveyard records re-checked in the misalignment hunt, less any the ledger took back. The re-checks are work on no
 * task, so the board's columns do not hold them; the board's "agent tasks done" line adds them to the Done column.
 */
export function crossChecksDone(ledger: readonly { seq: number; event: string; reverses?: number | null }[]): number {
  const reversed = new Set<number>();
  for (const e of ledger) if (typeof e.reverses === "number") reversed.add(e.reverses);
  let n = 0;
  for (const e of ledger) if (e.event === CROSS_CHECK_EVENT && !reversed.has(e.seq)) n++;
  return n;
}

export function boardColumns<T extends Pick<TaskRow, "state">>(rows: readonly T[], cap: number = COLUMN_CAP): BoardColumn<T>[] {
  return TASK_STATES.map((state) => {
    const list = rows.filter((r) => r.state === state);
    return { state, total: list.length, shown: list.slice(0, cap), moreHref: list.length > cap ? facetHref("state", state) : null };
  });
}

/** The task API's value for a task without a slot limit (api/src/tasks.ts, UNBOUNDED). */
const NO_LIMIT = 0;

export interface BoardTotals {
  tasks: number;
  /** Concurrent leases allowed in total by the tasks that have a slot limit. */
  slots: number;
  /** Slots under an active lease, on tasks that have a slot limit. */
  leased: number;
  /** Active leases on tasks without a slot limit. They fill no slot, so they are kept out of `leased` (issue 6944). */
  unlimited: number;
  /** Slots whose work was handed in. */
  fulfilled: number;
}

export function boardTotals(rows: readonly Pick<TaskRow, "slots" | "active" | "fulfilled">[]): BoardTotals {
  return rows.reduce((s, r) => ({
    tasks: s.tasks + 1, slots: s.slots + r.slots, leased: s.leased + (r.slots === NO_LIMIT ? 0 : r.active),
    unlimited: s.unlimited + (r.slots === NO_LIMIT ? r.active : 0), fulfilled: s.fulfilled + r.fulfilled,
  }), { tasks: 0, slots: 0, leased: 0, unlimited: 0, fulfilled: 0 });
}

/**
 * The count line above a board or a facet table: "3 tasks · 1 of 2 slots leased · 3 leased with no slot limit ·
 * 1 fulfilled". Leases on tasks without a slot limit are named apart, never counted against the fixed slots.
 * public/js/board-freshness.js writes the same line when it refreshes the counts; keep the two in step.
 */
export function totalsText(t: BoardTotals): string {
  const parts = [plural(t.tasks, "task")];
  if (t.tasks > 0 && t.slots === 0) parts.push(`${t.unlimited} leased, no slot limit`);
  else if (t.tasks > 0) {
    parts.push(`${t.leased} of ${plural(t.slots, "slot")} leased`);
    if (t.unlimited > 0) parts.push(`${t.unlimited} leased with no slot limit`);
  }
  if (t.fulfilled > 0) parts.push(`${t.fulfilled} fulfilled`);
  return parts.join(" · ");
}

/** "1 of 3 slots leased", with ", 1 fulfilled" when some of the work is already in. A task without a slot limit says so. */
export function slotText(t: Pick<TaskRow, "slots" | "active" | "fulfilled">): string {
  const done = t.fulfilled > 0 ? `, ${t.fulfilled} fulfilled` : "";
  return t.slots === NO_LIMIT ? `${t.active} leased${done}, no slot limit` : `${t.active} of ${plural(t.slots, "slot")} leased${done}`;
}

/**
 * The board row of a task that has no task file in the repo and is known only from the API snapshot (a generated
 * review round, for example). The snapshot carries such a task's title, kind and minimum tier (issue 6058). An older
 * snapshot does not: the row then shows the ID as its title, and an empty `min_tier` means "not known", so the board
 * never claims T1 for a task whose tier it was not told.
 */
export function liveTaskRow(t: SnapshotTaskLive): TaskRow {
  return {
    id: t.id, title: t.title ?? t.id, kind: t.kind ?? (t.id.startsWith("FND-") ? "finding-review" : "unknown"), track: t.skill_track ?? "general",
    min_tier: t.min_tier ?? "", slots: t.slots, active: t.active, fulfilled: t.fulfilled, state: t.state, holders: t.holders ?? [],
    targets: t.targets ?? (t.id.startsWith("FND-") ? [t.id] : []), priority: t.priority ?? 0, live: true,
  };
}
