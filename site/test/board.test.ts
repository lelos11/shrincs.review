// The task board's view model (site/src/lib/board.ts): the column cap, the "Show all" target and the empty stub
// (UX audit: the board was about 48,500px tall; KICKOFF19 section 5).
import { describe, expect, it } from "vitest";
import { TASK_STATES } from "@shrincs/checker";
import { COLUMN_CAP, boardColumns, boardTotals, columnCap, facetHref, facetRows, liveTaskRow, slotText, totalsText } from "../src/lib/board.ts";

type Row = { id: string; state: (typeof TASK_STATES)[number]; kind: string; track: string; slots: number; active: number; fulfilled: number };
const row = (n: number, over: Partial<Row> = {}): Row => ({
  id: `TASK-${String(n).padStart(6, "0")}`, state: "open", kind: "area-review", track: "general", slots: 1, active: 0, fulfilled: 0, ...over,
});
const many = (count: number, over: Partial<Row> = {}) => Array.from({ length: count }, (_, i) => row(i + 1, over));

describe("columnCap", () => {
  it("is 20 unless the build overrides it", () => {
    expect(COLUMN_CAP).toBe(20);
    expect(columnCap({})).toBe(20);
    expect(columnCap({ BOARD_COLUMN_CAP: "" })).toBe(20);
  });
  it("takes a whole number above zero from BOARD_COLUMN_CAP", () => {
    expect(columnCap({ BOARD_COLUMN_CAP: "1" })).toBe(1);
    expect(columnCap({ BOARD_COLUMN_CAP: "50" })).toBe(50);
  });
  it("ignores a value that is not a whole number above zero", () => {
    for (const bad of ["0", "-3", "2.5", "many", " "]) expect(columnCap({ BOARD_COLUMN_CAP: bad })).toBe(20);
  });
});

describe("boardColumns", () => {
  it("returns one column per task state, in protocol order, with or without tasks", () => {
    const cols = boardColumns([]);
    expect(cols.map((c) => c.state)).toEqual([...TASK_STATES]);
    for (const c of cols) expect(c).toMatchObject({ total: 0, shown: [], moreHref: null });
  });

  it("shows every task and no link when a column is at or under the cap", () => {
    const open = boardColumns(many(20)).find((c) => c.state === "open")!;
    expect(open.total).toBe(20);
    expect(open.shown).toHaveLength(20);
    expect(open.moreHref).toBeNull();
  });

  it("caps a longer column at 20 cards, in the given order, and links the state's facet page", () => {
    const rows = many(21);
    const open = boardColumns(rows).find((c) => c.state === "open")!;
    expect(open.total).toBe(21);
    expect(open.shown.map((t) => t.id)).toEqual(rows.slice(0, 20).map((t) => t.id));
    expect(open.moreHref).toBe("/board/state/open/");
  });

  it("applies the cap to each column on its own", () => {
    const cols = boardColumns([...many(600), ...many(3, { state: "full" }), ...many(25, { state: "retired" })]);
    const by = Object.fromEntries(cols.map((c) => [c.state, c]));
    expect(by.open).toMatchObject({ total: 600, moreHref: "/board/state/open/" });
    expect(by.open!.shown).toHaveLength(20);
    expect(by.full).toMatchObject({ total: 3, moreHref: null });
    expect(by.full!.shown).toHaveLength(3);
    expect(by.retired).toMatchObject({ total: 25, moreHref: "/board/state/retired/" });
    expect(by.proposed).toMatchObject({ total: 0, shown: [], moreHref: null });
    // The page can never show more than cap x states cards, whatever the number of tasks.
    expect(cols.reduce((s, c) => s + c.shown.length, 0)).toBeLessThanOrEqual(COLUMN_CAP * TASK_STATES.length);
  });

  it("keeps finished tasks (done) apart from tasks whose pull requests are still open (awaiting-outcome)", () => {
    // The API reports `done` once every slot's pull request is merged, and for a review task whose subject is decided.
    const cols = boardColumns([...many(2), ...many(30, { state: "done", slots: 3, fulfilled: 3 }), ...many(4, { state: "awaiting-outcome", fulfilled: 1 })]);
    const by = Object.fromEntries(cols.map((c) => [c.state, c]));
    expect(by.done).toMatchObject({ total: 30, moreHref: "/board/state/done/" });
    expect(by.done!.shown).toHaveLength(20);
    expect(by["awaiting-outcome"]).toMatchObject({ total: 4, moreHref: null });
    expect(by.open).toMatchObject({ total: 2 });
    expect(facetRows([...many(2), ...many(3, { state: "done" })], "state", "done")).toHaveLength(3);
  });

  it("takes another cap", () => {
    const open = boardColumns(many(2), 1).find((c) => c.state === "open")!;
    expect(open.shown.map((t) => t.id)).toEqual(["TASK-000001"]);
    expect(open.total).toBe(2);
    expect(open.moreHref).toBe("/board/state/open/");
  });
});

describe("facet pages", () => {
  it("builds the facet page address", () => {
    expect(facetHref("state", "awaiting-outcome")).toBe("/board/state/awaiting-outcome/");
    expect(facetHref("kind", "area-review")).toBe("/board/kind/area-review/");
    expect(facetHref("track", "formal-methods")).toBe("/board/track/formal-methods/");
  });
  it("lists the tasks of one kind, track or state, in the given order", () => {
    const rows = [row(1), row(2, { kind: "triage", track: "writing" }), row(3, { state: "paused" }), row(4, { kind: "triage" })];
    expect(facetRows(rows, "kind", "triage").map((t) => t.id)).toEqual(["TASK-000002", "TASK-000004"]);
    expect(facetRows(rows, "track", "writing").map((t) => t.id)).toEqual(["TASK-000002"]);
    expect(facetRows(rows, "state", "paused").map((t) => t.id)).toEqual(["TASK-000003"]);
    expect(facetRows(rows, "state", "done")).toEqual([]);
  });
});

describe("totals and slot text", () => {
  it("adds up tasks, slots, active leases and fulfilled slots", () => {
    expect(boardTotals([row(1, { slots: 3, active: 1 }), row(2), row(3, { slots: 2, active: 1, fulfilled: 1 })])).toEqual({ tasks: 3, slots: 6, leased: 2, unlimited: 0, fulfilled: 1 });
    expect(boardTotals([])).toEqual({ tasks: 0, slots: 0, leased: 0, unlimited: 0, fulfilled: 0 });
  });
  // Issue 6944: the board said "4 of 2 slots leased" for these two tasks, and "3 of 0 slots leased" for the second alone.
  it("keeps leases on tasks without a slot limit out of the fixed slots", () => {
    const fixed = row(1, { slots: 2, active: 1 }), open = row(2, { slots: 0, active: 3, fulfilled: 2 });
    expect(boardTotals([fixed, open])).toEqual({ tasks: 2, slots: 2, leased: 1, unlimited: 3, fulfilled: 2 });
    expect(totalsText(boardTotals([fixed, open]))).toBe("2 tasks · 1 of 2 slots leased · 3 leased with no slot limit · 2 fulfilled");
    expect(totalsText(boardTotals([open]))).toBe("1 task · 3 leased, no slot limit · 2 fulfilled");
    expect(totalsText(boardTotals([fixed]))).toBe("1 task · 1 of 2 slots leased");
    expect(totalsText(boardTotals([fixed, row(3, { slots: 0 })]))).toBe("2 tasks · 1 of 2 slots leased");
    expect(totalsText(boardTotals([]))).toBe("0 tasks");
    const big = row(4, { slots: 66178, active: 1612, fulfilled: 41222 });
    expect(totalsText(boardTotals([big]))).toBe("1 task · 1,612 of 66,178 slots leased · 41,222 fulfilled");
  });
  it("writes the slots of a task with the right plural", () => {
    expect(slotText({ slots: 3, active: 1, fulfilled: 0 })).toBe("1 of 3 slots leased");
    expect(slotText({ slots: 1, active: 0, fulfilled: 0 })).toBe("0 of 1 slot leased");
    expect(slotText({ slots: 2, active: 1, fulfilled: 1 })).toBe("1 of 2 slots leased, 1 fulfilled");
  });
  it("says so when a task has no slot limit (0 in the task API)", () => {
    expect(slotText({ slots: 0, active: 3, fulfilled: 0 })).toBe("3 leased, no slot limit");
    expect(slotText({ slots: 0, active: 1, fulfilled: 2 })).toBe("1 leased, 2 fulfilled, no slot limit");
  });
});

describe("liveTaskRow: a task with no task file, known only from the API snapshot (issue 6058)", () => {
  const live = { state: "full" as const, slots: 4, active: 4, fulfilled: 0, holders: [] };
  it("takes the title, kind and minimum tier of a generated T2 review from the snapshot", () => {
    const r = liveTaskRow({ ...live, id: "TASK-900966", title: "Review FND-005030 (round 1)", kind: "finding-review", min_tier: "T2", targets: ["FND-005030"] });
    expect(r).toMatchObject({
      id: "TASK-900966", title: "Review FND-005030 (round 1)", kind: "finding-review", track: "general", min_tier: "T2",
      targets: ["FND-005030"], priority: 0, state: "full", slots: 4, active: 4, live: true,
    });
    expect(facetRows([r], "kind", "finding-review")).toHaveLength(1);
    expect(liveTaskRow({ ...live, id: "TASK-900967", title: "t", kind: "object-review", min_tier: "T1", skill_track: "engineering", priority: 50 }))
      .toMatchObject({ track: "engineering", priority: 50, targets: [], min_tier: "T1" });
  });
  it("does not claim a minimum tier when an older snapshot has none", () => {
    const r = liveTaskRow({ ...live, id: "TASK-900966" });
    expect(r).toMatchObject({ title: "TASK-900966", kind: "unknown", track: "general", min_tier: "", targets: [], priority: 0 });
  });
});
