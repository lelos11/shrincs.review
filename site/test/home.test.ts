// The homepage's numbers, sentences, links and lists (site/src/lib/home.ts). The guide its read line points at
// (/results.txt) is checked in results-txt.test.ts, which loads the fixture records.
import { describe, expect, it } from "vitest";
import type { TaskState } from "@shrincs/checker";
import { boardColumns, crossChecksDone } from "../src/lib/board.ts";
import { AREAS, HOME_NOTICES_MAX, RESULTS_LINKS, RUN_LINKS, areaName, atlasLink, currentNotices, homeNotices, homeResults, num, resultsLead, roundEndLabel, runTime, statusRun, titleParts, type AcceptedFinding } from "../src/lib/home.ts";

describe("homeResults", () => {
  const f = (stratum: AcceptedFinding["stratum"], verified: AcceptedFinding["verified"]): AcceptedFinding => ({ id: "FND-000000", stratum, verified });

  it("leads with high and critical findings in the specification and its consensus code only", () => {
    const r = homeResults([
      f("core-protocol", "critical"), f("core-consensus", "high"), f("core-node", "high"), f("auxiliary-apps", "critical"),
      f("core-protocol", "medium"), f("core-consensus", "medium"), f("core-node", "medium"), f("auxiliary-apps", "medium"),
      f("core-protocol", "low"), f("core-protocol", null),
    ], 7);
    expect(r.seriousInSpecAndConsensus).toBe(2);
    expect(r.mediumInSpecAndConsensus).toBe(2);
    expect(r.accepted).toBe(10);
    expect(r.held).toBe(7);
  });

  it("splits the total into SHRINCS itself (spec, consensus, node) and other software, and by area", () => {
    const r = homeResults([f("core-protocol", "low"), f("core-consensus", null), f("core-node", "high"), f("auxiliary-apps", "medium"), f("auxiliary-apps", "low")], 0);
    expect(r.byArea).toEqual({ "core-protocol": 1, "core-consensus": 1, "core-node": 1, "auxiliary-apps": 2 });
    expect(r.shrincsItself).toBe(3);
    expect(r.otherSoftware).toBe(2);
    expect(r.shrincsItself + r.otherSoftware).toBe(r.accepted);
    expect(Object.values(r.byArea).reduce((a, b) => a + b, 0)).toBe(r.accepted);
  });

  it("counts nothing when nothing is accepted", () => {
    expect(homeResults([], 0)).toMatchObject({ accepted: 0, shrincsItself: 0, otherSoftware: 0, seriousInSpecAndConsensus: 0, mediumInSpecAndConsensus: 0 });
  });
});

describe("resultsLead", () => {
  const say = (serious: number, medium: number) => {
    const l = resultsLead(serious, medium);
    return `${l.before}${l.serious}${l.after} ${l.medium}${l.end}`.replace(/\u00a0/g, " ");
  };

  it("leads with what is not there when no high or critical finding is accepted", () => {
    expect(say(0, 28)).toBe("So far: no high or critical finding in the SHRINCS specification or its consensus code. 28 medium findings accepted there.");
    expect(say(0, 1)).toBe("So far: no high or critical finding in the SHRINCS specification or its consensus code. 1 medium finding accepted there.");
    expect(say(0, 0)).toBe("So far: no high or critical finding in the SHRINCS specification or its consensus code. No medium findings accepted there.");
  });

  it("counts them when there are some, singular and plural", () => {
    expect(say(1, 28)).toBe("So far: 1 high or critical finding accepted in the SHRINCS specification or its consensus code. 28 medium findings accepted there.");
    expect(say(2, 0)).toBe("So far: 2 high or critical findings accepted in the SHRINCS specification or its consensus code. No medium findings accepted there.");
    expect(say(1234, 5)).toContain("1,234 high or critical findings accepted");
  });

  it("keeps each count with its noun on one line, and the counts are the parts the page links", () => {
    const l = resultsLead(3, 4);
    expect(l.serious).toBe("3\u00a0high or critical findings");
    expect(l.medium).toBe("4\u00a0medium findings");
  });
});

describe("where the results lead", () => {
  it("opens the Atlas list filtered to what each number counts", () => {
    expect(RESULTS_LINKS).toEqual({
      serious: "/atlas/?area=core-protocol,core-consensus&sev=critical,high&status=accepted",
      medium: "/atlas/?area=core-protocol,core-consensus&sev=medium&status=accepted",
      shrincsItself: "/atlas/?area=core-protocol,core-consensus,core-node&status=accepted",
      otherSoftware: "/atlas/?area=auxiliary-apps&status=accepted",
      // The Atlas shows held checks by area and topic. The Graveyard's tally shows their total, but /graveyard/ is
      // tens of megabytes, too heavy to open from the homepage.
      held: "/atlas/",
    });
  });

  it("writes the filters in the Atlas's order and leaves out empty ones", () => {
    expect(atlasLink({})).toBe("/atlas/");
    expect(atlasLink({ status: ["accepted"], area: [] })).toBe("/atlas/?status=accepted");
    expect(atlasLink({ sev: ["low"], area: ["core-node"] })).toBe("/atlas/?area=core-node&sev=low");
    // The values read back as the Atlas reads them (public/js/atlas.js: URLSearchParams, then split at commas).
    const p = new URL(RESULTS_LINKS.serious, "https://x.test").searchParams;
    expect([p.get("area")!.split(","), p.get("sev")!.split(","), p.get("status")!.split(",")]).toEqual([["core-protocol", "core-consensus"], ["critical", "high"], ["accepted"]]);
  });
});

describe("statusRun", () => {
  const task = (state: TaskState) => ({ state });
  const lease = (state: string) => ({ state });

  it("counts contributors, the tasks done, and the leases active now", () => {
    const run = statusRun({
      people: [1, 2, 3],
      tasks: [task("done"), task("open"), task("done"), task("awaiting-outcome"), task("full"), task("retired")],
      leases: [lease("active"), lease("active"), lease("active"), lease("fulfilled"), lease("released"), lease("expired"), lease("revoked")],
      crossChecks: 0,
    });
    expect(run).toEqual({ contributors: 3, tasksDone: 2, inProgress: 3 });
  });

  it("counts the tasks done as the task board's Done column does, not the work handed in but not merged", () => {
    // Work handed in for every slot but not merged yet is "awaiting-outcome", not done.
    const tasks = [task("done"), task("awaiting-outcome"), task("done"), task("open"), task("done")];
    const run = statusRun({ people: [], tasks, leases: [], crossChecks: 0 });
    expect(run.tasksDone).toBe(3);
    expect(run.tasksDone).toBe(boardColumns(tasks).find((c) => c.state === "done")!.total);
  });

  it("adds the cross-checks of the misalignment hunt, which no task holds (owner, 2026-12-15)", () => {
    const ledger = [
      { seq: 1, event: "graveyard-mission-check" },
      { seq: 2, event: "graveyard-mission-check" },
      { seq: 3, event: "null-result-accepted" },
      { seq: 4, event: "graveyard-mission-check" },
      { seq: 5, event: "reversal", reverses: 4 },
    ];
    // Three checks, one taken back by the ledger.
    expect(crossChecksDone(ledger)).toBe(2);
    expect(crossChecksDone([])).toBe(0);
    const run = statusRun({ people: [], tasks: [task("done"), task("open")], leases: [], crossChecks: crossChecksDone(ledger) });
    expect(run.tasksDone).toBe(3);
  });

  it("counts nothing when there is nothing", () => {
    expect(statusRun({ people: [], tasks: [], leases: [], crossChecks: 0 })).toEqual({ contributors: 0, tasksDone: 0, inProgress: 0 });
  });

  it("links each number to the page that shows the same number", () => {
    // The tasks done open the board at its "agent tasks done" line, which gives the same sum and its parts.
    expect(RUN_LINKS).toEqual({ contributors: "/people/", tasksDone: "/board/#work-done", inProgress: "/status/live/" });
  });

  it("gives the time as hours and minutes in UTC, with the full instant for the time element", () => {
    expect(runTime("2026-12-15T20:21:50.115Z")).toEqual({ iso: "2026-12-15T20:21:50Z", text: "20:21 UTC" });
    expect(runTime("2026-12-10T12:00:00Z")).toEqual({ iso: "2026-12-10T12:00:00Z", text: "12:00 UTC" });
    // A value that is not a time comes back as it is, never "Invalid Date".
    expect(runTime("not a time").text).toBe("not a time");
  });
});

describe("areas and numbers", () => {
  it("names the four areas in reading order, in the pages' own words", () => {
    expect(AREAS.map((a) => a.stratum)).toEqual(["core-protocol", "core-consensus", "core-node", "auxiliary-apps"]);
    expect(AREAS.map((a) => a.name)).toEqual(["Specification and proofs", "Consensus code", "Node (non-consensus)", "Other software"]);
    expect(areaName("core-node")).toBe("Node (non-consensus)");
    for (const a of AREAS) expect(a.name).not.toMatch(/stratum|zone|perimeter/i);
  });

  it("writes counts with thousands separators", () => {
    expect(num(1577)).toBe("1,577");
    expect(num(22896)).toBe("22,896");
    expect(num(0)).toBe("0");
  });
});

describe("currentNotices", () => {
  it("drops a notice once a later one starts from the version it introduced, newest first", () => {
    const n = (id: string, date: string, rv: [string, string] | null) => ({ id, date, ruleVersions: rv ? { old: rv[0], new: rv[1] } : null });
    const all = [
      n("A", "2026-12-01", ["R2", "R3"]),
      n("B", "2026-12-05", ["R3", "R4"]),
      n("C", "2026-12-03", null),
      n("D", "2026-12-08", ["P1", "P2"]),
    ];
    expect(currentNotices(all).map((x) => x.id)).toEqual(["D", "B", "C"]);
    expect(currentNotices([])).toEqual([]);
  });
});

describe("homeNotices", () => {
  const n = (id: string, date: string, rv: [string, string] | null = null) => ({ id, date, ruleVersions: rv ? { old: rv[0], new: rv[1] } : null });

  it("lists every current notice, not only the newest, newest first", () => {
    const all = [n("R3", "2026-12-01", ["R2", "R3"]), n("R4", "2026-12-05", ["R3", "R4"]), n("POLICY", "2026-12-03")];
    expect(homeNotices(all).map((x) => x.id)).toEqual(["R4", "POLICY"]);
  });

  it("stops at a few; All notices has the rest", () => {
    const many = Array.from({ length: HOME_NOTICES_MAX + 2 }, (_, i) => n(`N${i}`, `2026-12-${String(10 + i).padStart(2, "0")}`));
    expect(homeNotices(many)).toHaveLength(HOME_NOTICES_MAX);
    expect(homeNotices(many)[0]!.id).toBe(`N${HOME_NOTICES_MAX + 1}`);
    expect(homeNotices([])).toEqual([]);
  });
});

describe("titleParts", () => {
  it("keeps code-like words whole and gives the title back unchanged", () => {
    const title = "Sock::WaitMany can stall when -maxuploadtarget is set in debug.log rotation";
    const parts = titleParts(title);
    expect(parts.map((p) => p.text).join("")).toBe(title);
    expect(parts.filter((p) => p.keep).map((p) => p.text)).toEqual(["Sock::WaitMany", "-maxuploadtarget", "debug.log"]);
  });

  it("leaves plain words, short words and very long words free to wrap", () => {
    expect(titleParts("Restored signer state can reuse a stateful leaf")).toEqual([{ text: "Restored signer state can reuse a stateful leaf", keep: false }]);
    expect(titleParts("a.b is x").filter((p) => p.keep)).toEqual([]);
    const url = "https://example.org/a/very/long/path/that/would/push/a/phone/sideways";
    expect(titleParts(`see ${url}`).filter((p) => p.keep)).toEqual([]);
  });
});

describe("roundEndLabel", () => {
  it("states the end of the round in New York time, as the rules do", () => {
    // Tuesday 2026-12-22, 9:00 AM EST is 14:00 UTC.
    expect(roundEndLabel(Date.parse("2026-12-22T14:00:00Z"))).toBe("Tuesday 2026-12-22, 9:00 AM ET");
    // In summer (EDT) 9:00 AM is 13:00 UTC.
    expect(roundEndLabel(Date.parse("2026-07-07T13:00:00Z"))).toBe("Tuesday 2026-07-07, 9:00 AM ET");
  });
});
