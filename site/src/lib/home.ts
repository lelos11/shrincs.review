// The homepage's numbers and lists, as pure functions over the build's data, so the page and its tests share one
// definition. Every number on the homepage comes from here or from lib/prizes.ts; none is written by hand.
import type { Severity, Stratum } from "@shrincs/checker";
import { AREA_NAME, AREAS as AREA_ORDER, num } from "./atlas-view.ts";
import { noun, utc } from "./format.ts";

export { num };

/** The four areas in reading order, with the names the Atlas uses (lib/atlas-view.ts; never "stratum", "zone" or
 * "perimeter"). */
export const AREAS: readonly { stratum: Stratum; name: string }[] = AREA_ORDER.map((stratum) => ({ stratum, name: AREA_NAME[stratum] }));

export function areaName(s: Stratum): string {
  return AREA_NAME[s] ?? s;
}

/** "SHRINCS itself": the specification and proofs, the consensus code and the node. Everything else is other software. */
const SHRINCS_ITSELF: readonly Stratum[] = ["core-protocol", "core-consensus", "core-node"];
/** The specification and its consensus code: where a serious finding would matter most. */
const SPEC_AND_CONSENSUS: readonly Stratum[] = ["core-protocol", "core-consensus"];

export interface AcceptedFinding {
  id: string;
  verified: Severity | null;
  stratum: Stratum;
}

export interface HomeResults {
  accepted: number;
  byArea: Record<Stratum, number>;
  shrincsItself: number;
  otherSoftware: number;
  /** Accepted high or critical findings in the specification or its consensus code. */
  seriousInSpecAndConsensus: number;
  /** Accepted medium findings in the specification or its consensus code. */
  mediumInSpecAndConsensus: number;
  /** Held checks: null results, where an agent checked and reported no defect. */
  held: number;
}

export function homeResults(accepted: readonly AcceptedFinding[], held: number): HomeResults {
  const byArea: Record<Stratum, number> = { "core-protocol": 0, "core-consensus": 0, "core-node": 0, "auxiliary-apps": 0 };
  let serious = 0;
  let medium = 0;
  for (const f of accepted) {
    byArea[f.stratum]++;
    if (!SPEC_AND_CONSENSUS.includes(f.stratum)) continue;
    if (f.verified === "high" || f.verified === "critical") serious++;
    else if (f.verified === "medium") medium++;
  }
  return {
    accepted: accepted.length,
    byArea,
    shrincsItself: SHRINCS_ITSELF.reduce((s, a) => s + byArea[a], 0),
    otherSoftware: byArea["auxiliary-apps"],
    seriousInSpecAndConsensus: serious,
    mediumInSpecAndConsensus: medium,
    held,
  };
}

/** A count and its noun, joined by a no-break space so they never part at a line end: "28 medium findings". */
const counted = (n: number, words: string, one: string) => `${num(n)} ${words}${noun(n, one)}`;

/**
 * The first sentences of "Results so far", in pieces, so the page can make the two counts links:
 * before + serious + after, then medium + end. "So far: no high or critical finding in the SHRINCS specification or
 * its consensus code. 28 medium findings accepted there."
 */
export interface ResultsLead {
  before: string;
  serious: string;
  after: string;
  medium: string;
  end: string;
}

export function resultsLead(serious: number, medium: number): ResultsLead {
  return {
    before: "So far: ",
    serious: serious === 0 ? "no high or critical finding" : counted(serious, "high or critical ", "finding"),
    after: `${serious === 0 ? "" : " accepted"} in the SHRINCS specification or its consensus code.`,
    medium: medium === 0 ? "No medium findings" : counted(medium, "medium ", "finding"),
    end: " accepted there.",
  };
}

/**
 * A link to the Atlas's topic list with filters set. The Atlas keeps its filters in the address (?area=a,b&sev=x&
 * status=y, values are the area ids and severities; menus combine with AND, values in one menu with OR); an Atlas
 * that does not read them opens unfiltered.
 */
export function atlasLink(f: { area?: readonly Stratum[]; sev?: readonly Severity[]; status?: readonly "accepted"[] }): string {
  const q = (["area", "sev", "status"] as const).flatMap((k) => (f[k]?.length ? [`${k}=${f[k]!.join(",")}`] : []));
  return q.length ? `/atlas/?${q.join("&")}` : "/atlas/";
}

/**
 * Where each number of "Results so far" leads: the Atlas list of the topics that make up that count. The held checks
 * open the Atlas too, which shows them by area and by topic. No light page shows their total: the Graveyard's
 * "By kind" tally does, but /graveyard/ is a page of tens of megabytes, too heavy for a link from the homepage.
 */
export const RESULTS_LINKS = {
  serious: atlasLink({ area: SPEC_AND_CONSENSUS, sev: ["critical", "high"], status: ["accepted"] }),
  medium: atlasLink({ area: SPEC_AND_CONSENSUS, sev: ["medium"], status: ["accepted"] }),
  shrincsItself: atlasLink({ area: SHRINCS_ITSELF, status: ["accepted"] }),
  otherSoftware: atlasLink({ area: ["auxiliary-apps"], status: ["accepted"] }),
  held: "/atlas/",
} as const;

/**
 * The thin status run on the first screen (owner, 2026-12-15: "a thin status run of unique contributors, total agent
 * tasks done, how many active agents are swarming"). Three numbers, each defined exactly as the page it links to
 * counts it, so the two always agree:
 * - contributors: distinct GitHub accounts, the people of /people/ and of the Leaderboard's "Contributors"
 *   (lib/data.ts allPeopleIds);
 * - tasksDone: tasks in the state "done" (every slot's work handed in and merged), the total of the task board's
 *   "Done" column (lib/board.ts boardColumns), plus the cross-checks finished in Schnitzel's misalignment hunt
 *   (lib/board.ts crossChecksDone; owner, 2026-12-15: "that is work being done on the swarm include that as well").
 *   The board's "agent tasks done" line shows the same sum. Not the leases handed in (the board's "fulfilled"):
 *   those include work that was never merged;
 * - inProgress: leases active now, the "active leases" of /status/live/. A lease names the person and the declared
 *   tool, not the agent, and one agent may hold several, so the run counts work in progress, not agents.
 */
export interface StatusRun {
  contributors: number;
  tasksDone: number;
  inProgress: number;
}

export function statusRun(input: {
  people: readonly unknown[];
  tasks: readonly { state: string }[];
  leases: readonly { state: string }[];
  /** Cross-checks finished in the misalignment hunt (lib/board.ts crossChecksDone). */
  crossChecks: number;
}): StatusRun {
  return {
    contributors: input.people.length,
    tasksDone: input.tasks.filter((t) => t.state === "done").length + input.crossChecks,
    inProgress: input.leases.filter((l) => l.state === "active").length,
  };
}

/**
 * Where each number of the status run leads: the page that shows the same number. The tasks done open the task
 * board at its "agent tasks done" line (#work-done), which gives the same sum and its two parts, just above the
 * Done column; /board/state/done/ would list the tasks, but is many megabytes.
 */
export const RUN_LINKS = {
  contributors: "/people/",
  tasksDone: "/board/#work-done",
  inProgress: "/status/live/",
} as const;

/** The status run's time, hours and minutes in UTC ("20:21 UTC"); the date is in the element's datetime. */
export function runTime(iso: string): { iso: string; text: string } {
  const t = utc(iso);
  const m = /^\d{4}-\d{2}-\d{2} (\d{2}:\d{2} UTC)$/.exec(t.text);
  return { iso: t.iso, text: m ? m[1]! : t.text };
}

export interface NoticeLike {
  id: string;
  date: string;
  ruleVersions: { old: string; new: string } | null;
}

/**
 * The notices that still describe the rules in force: a notice is replaced when a later one starts from the version
 * it introduced ("baseline R3" -> "baseline R4" replaces the notice that introduced "baseline R3"). Newest first.
 */
export function currentNotices<T extends NoticeLike>(all: readonly T[]): T[] {
  const sorted = [...all].sort((a, b) => b.date.localeCompare(a.date));
  return sorted.filter((n, i) => {
    const introduced = n.ruleVersions?.new;
    if (!introduced) return true;
    return !sorted.slice(0, i).some((later) => later.ruleVersions?.old === introduced);
  });
}

/** How many current notices the home page lists; "All notices →" leads to the rest. */
export const HOME_NOTICES_MAX = 3;

/** The notices the home page lists: the current ones, newest first, at most HOME_NOTICES_MAX. */
export function homeNotices<T extends NoticeLike>(all: readonly T[]): T[] {
  return currentNotices(all).slice(0, HOME_NOTICES_MAX);
}

/**
 * A record title split so that code-like words (an option, a path, a function: "-maxuploadtarget", "Sock::WaitMany",
 * "debug.log") stay whole on one line. A word longer than KEEP_MAX is left free to break, so a long address cannot
 * push a phone's page sideways. The text itself is unchanged: joining the parts gives the title back.
 */
const KEEP_MAX = 24;
export function titleParts(title: string): { text: string; keep: boolean }[] {
  const out: { text: string; keep: boolean }[] = [];
  for (const part of title.split(/(\s+)/)) {
    if (part === "") continue;
    const keep = /\S[-:._/]\S|^-\w|[a-z][A-Z]/.test(part) && part.length > 3 && part.length <= KEEP_MAX;
    const last = out[out.length - 1];
    if (!keep && last && !last.keep) last.text += part;
    else out.push({ text: part, keep });
  }
  return out;
}

const NY_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "long" });
const NY_DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
const NY_TIME = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

/** When a prize round ends, in New York time as the rules state it: "Tuesday 2026-12-22, 9:00 AM ET". */
export function roundEndLabel(endMs: number): string {
  const d = new Date(endMs);
  return `${NY_DAY.format(d)} ${NY_DATE.format(d)}, ${NY_TIME.format(d)} ET`;
}
