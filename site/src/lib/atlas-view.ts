// The words and orderings of the Atlas pages (/atlas/, /atlas/<area>/, /atlas/topic/<slug>/). Pure functions with no
// data loading, so they are unit-tested on their own (site/test/atlas-view.test.ts); lib/atlas-pages.ts applies them
// to the build's records.
import { STRATA, SUBLAYERS_BY_STRATUM, type Severity, type Stratum } from "@shrincs/checker";
import { num } from "./format.ts";

/** The four areas, always in this order and with these names (the Atlas never says stratum, zone or perimeter). */
export const AREAS: readonly Stratum[] = STRATA;
export const AREA_NAME: Record<Stratum, string> = {
  "core-protocol": "Specification and proofs",
  "core-consensus": "Consensus code",
  "core-node": "Node (non-consensus)",
  "auxiliary-apps": "Other software",
};
/** What each area holds, in one sentence. */
export const AREA_WHAT: Record<Stratum, string> = {
  "core-protocol": "The SHRINCS specification text, its reference code and test vectors, and the proofs and security analysis.",
  "core-consensus": "The consensus code of the SHRINCS test-network node, a fork of Bitcoin Core: script and signature hashing, the SHRINCS and P-521 verifiers, block validation and Tripwire, and CHECKSIGMUX.",
  "core-node": "The rest of the SHRINCS test-network node: resource use and DoS limits, the node wallet, mempool, relay policy and RPC, the node tests and the desktop GUI.",
  "auxiliary-apps": "Wallets and descriptor libraries, other SHRINCS implementations and verifiers, explorers and research kits.",
};
/** The three core areas: the SHRINCS specification, and the consensus and node code of the test-network node. */
const CORE_AREAS: readonly Stratum[] = ["core-protocol", "core-consensus", "core-node"];
export const isCore = (area: Stratum): boolean => CORE_AREAS.includes(area);

/** Plain names of the sub-areas (the checker's sub-layers), in the checker's order within each area. */
export const SUBAREA_NAME: Record<string, string> = {
  "spec-normative": "Specification text",
  "reference-vectors": "Reference code and test vectors",
  "formal-proofs": "Proofs and security analysis",
  "consensus-script": "Script and signature hashing",
  "consensus-crypto": "SHRINCS and P-521 verifiers",
  "consensus-validation": "Block validation and Tripwire",
  "consensus-csm": "CHECKSIGMUX (leaf version 0xc2)",
  "node-resource-monitoring": "Resource use and DoS limits",
  "node-reference-wallet": "Node wallet",
  "node-mempool-policy": "Mempool, relay policy and RPC",
  "node-tests-vectors": "Node tests",
  "node-gui-qt": "Desktop GUI",
  "aux-wallets-descriptors": "BDK wallet and Miniscript",
  "aux-alt-verifiers": "GSR and Simplicity verifiers",
  "aux-third-party-libs": "Independent signers and libraries",
  "aux-explorers-kits": "Explorers, benchmarks and research kits",
};
const SUBAREAS_OF = Object.fromEntries(STRATA.map((s) => [s, SUBLAYERS_BY_STRATUM[s].map((d) => d.id)])) as unknown as Record<Stratum, readonly string[]>;

/**
 * A topic's own sub-area, or null. The export takes a topic's sub-layer from its anchor record, so some topics carry a
 * sub-layer of another area ("SHRINCS and P-521 verifiers" on a Node topic); such a topic shows its area alone and is
 * in no sub-area group.
 */
export function ownSubarea(area: Stratum, sublayer: string): string | null {
  return SUBAREAS_OF[area].includes(sublayer) && SUBAREA_NAME[sublayer] ? sublayer : null;
}

/** Worst first. */
export const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "informational"];
/** Counts by severity, in SEVERITIES order. */
export type SevVector = [number, number, number, number, number];
export const emptySev = (): SevVector => [0, 0, 0, 0, 0];
export const fromSevRecord = (r: Record<Severity, number>): SevVector => SEVERITIES.map((s) => r[s] ?? 0) as SevVector;

export { num };

/** "6 medium, 3 low, 3 informational"; "" when every count is zero. */
export function sevText(v: readonly number[]): string {
  return SEVERITIES.map((s, i) => (v[i]! > 0 ? `${num(v[i]!)} ${s}` : "")).filter(Boolean).join(", ");
}

/** The worst level that has a count, and the count: { sev: "medium", n: 6 }. Null when every count is zero. */
export function worst(v: readonly number[]): { sev: Severity; n: number } | null {
  const i = v.findIndex((n) => n > 0);
  return i < 0 ? null : { sev: SEVERITIES[i]!, n: v[i]! };
}

/** The critical and high part of an area's accepted findings, for a one-line total: "1 high"; "" when none. */
export function gravePart(v: readonly number[]): string {
  return sevText([v[0]!, v[1]!, 0, 0, 0]);
}

export interface RankInput {
  area: Stratum;
  acc: readonly number[];
  review: number;
  held: number;
  title: string;
  slug: string;
}

/**
 * The topic order of the Atlas, "most serious first, core areas first": the three core areas before other software
 * (the core areas ranked together); then accepted findings compared level by level from critical down, more first
 * (1 high beats 30 medium); then more findings under review; then more checks held; then title and slug.
 */
export function compareTopics(a: RankInput, b: RankInput): number {
  const core = Number(isCore(b.area)) - Number(isCore(a.area));
  if (core) return core;
  for (let i = 0; i < SEVERITIES.length; i++) {
    const d = (b.acc[i] ?? 0) - (a.acc[i] ?? 0);
    if (d) return d;
  }
  return b.review - a.review || b.held - a.held || a.title.localeCompare(b.title) || a.slug.localeCompare(b.slug);
}

/** Finding states that are filed and not yet decided (the checker's set). */
const UNDER_REVIEW_STATES: ReadonlySet<string> = new Set(["intake", "in-review", "contested", "escalated-review", "maintainer-decision", "reopened"]);
export type FindingGroup = "accepted" | "review" | "other";
export function findingGroup(state: string): FindingGroup {
  return state === "accepted" ? "accepted" : UNDER_REVIEW_STATES.has(state) ? "review" : "other";
}

/** A finding state in plain words. */
export function stateWords(state: string): string {
  const words: Record<string, string> = {
    intake: "just filed",
    "in-review": "under review",
    contested: "contested",
    "escalated-review": "sent to more reviewers",
    "maintainer-decision": "maintainer to decide",
    reopened: "reopened",
    "intake-rejected": "rejected at intake",
  };
  return words[state] ?? state;
}

/**
 * "3 of 3 reviews agree", "2 of 4 reviews say valid" (the verb in its plural form); "no peer review yet" when there
 * is none.
 */
export function agreeText(agree: number, total: number, verb = "agree"): string {
  if (total === 0) return "no peer review yet";
  if (total > 1) return `${num(agree)} of ${num(total)} reviews ${verb}`;
  const one = verb.replace(/^(\w+)/, (w) => (w === "say" ? "says" : `${w}s`));
  return `${num(agree)} of 1 review ${one}`;
}

/**
 * A held check's title for a list headed "Held checks": a leading "Null result: " is dropped and "Null result
 * (already-known): x" reads "Already known: x". A first word that is a plain lowercase word is capitalised; a first
 * word that is code (shrincs_verify, depth-1, par=1) is left as written. The record itself is unchanged.
 */
export function heldTitle(title: string): string {
  let t = title.trim();
  const known = /^null result\s*\(already[- ]known\)\s*[:\-–]\s*/i;
  if (known.test(t)) return `Already known: ${t.replace(known, "")}`;
  t = t.replace(/^null result\s*[:\-–]\s*/i, "");
  return t.replace(/^([a-z]+)(?=\s|$)/, (w) => w.charAt(0).toUpperCase() + w.slice(1));
}

/** The places of an open task in words: "all 3 places taken: 2 done, 1 in progress", "2 of 3 places open: 1 done". */
export function placesText(slots: number, active: number, fulfilled: number, state: string): string {
  if (state === "proposed") return "proposed, not open yet";
  const parts = [fulfilled > 0 ? `${num(fulfilled)} done` : "", active > 0 ? `${num(active)} in progress` : ""].filter(Boolean).join(", ");
  const free = Math.max(0, slots - active - fulfilled);
  const head = free === 0 ? `all ${num(slots)} ${slots === 1 ? "place" : "places"} taken` : `${num(free)} of ${num(slots)} ${slots === 1 ? "place" : "places"} open`;
  return parts ? `${head}: ${parts}` : head;
}

/** The findings of a topic that are neither accepted nor under review, by kind. "closed" holds the rare rest
 * (rejected at intake, rescoped, redacted). */
export interface OtherCounts {
  refuted: number;
  duplicate: number;
  withdrawn: number;
  closed: number;
}
const otherTotal = (c: OtherCounts) => c.refuted + c.duplicate + c.withdrawn + c.closed;
const OTHER_KINDS: { key: keyof OtherCounts; one: string; many: string; a: string }[] = [
  { key: "refuted", one: "refuted", many: "refuted", a: "refuted" },
  { key: "duplicate", one: "duplicate", many: "duplicates", a: "a duplicate" },
  { key: "withdrawn", one: "withdrawn", many: "withdrawn", a: "withdrawn" },
  { key: "closed", one: "closed", many: "closed", a: "closed" },
];
const orList = (words: string[]) => (words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);

/** "110 of them refuted or duplicates"; "1 of them a duplicate". */
export function otherPhrase(c: OtherCounts): string {
  const n = otherTotal(c);
  const kinds = OTHER_KINDS.filter((k) => c[k.key] > 0);
  if (n === 1) return `1 of them ${kinds[0]!.a}`;
  return `${num(n)} of them ${orList(kinds.map((k) => k.many))}`;
}

/**
 * The head line of a topic page: "280 findings in all, 110 of them refuted or duplicates." When none is left standing:
 * "1 finding, refuted."; "3 findings, all refuted or duplicates."
 */
export function findingsLine(total: number, c: OtherCounts): string {
  if (total === 0) return "No finding filed yet.";
  const n = otherTotal(c);
  if (n > 0 && n === total) {
    const kinds = OTHER_KINDS.filter((k) => c[k.key] > 0);
    return total === 1 ? `1 finding, ${kinds[0]!.a}.` : `${num(total)} findings, all ${orList(kinds.map((k) => k.many))}.`;
  }
  const head = `${num(total)} ${total === 1 ? "finding" : "findings"} in all`;
  return n ? `${head}, ${otherPhrase(c)}.` : `${head}.`;
}

/** The kinds that occur, for "topics whose findings were all …": "refuted or duplicates"; "refuted, duplicates or withdrawn". */
export function otherKindsWords(c: OtherCounts): string {
  return orList(OTHER_KINDS.filter((k) => c[k.key] > 0).map((k) => k.many));
}

/** A finding state, as one of the kinds of OtherCounts (for a finding that is neither accepted nor under review). */
export function otherKind(state: string): keyof OtherCounts {
  return state === "refuted" || state === "duplicate" || state === "withdrawn" ? state : "closed";
}

/** The fold of a topic page's other findings: "110 refuted or duplicate findings (90 refuted, 20 duplicates)". */
export function otherFoldText(c: OtherCounts): string {
  const n = otherTotal(c);
  const kinds = OTHER_KINDS.filter((k) => c[k.key] > 0);
  const head = `${num(n)} ${orList(kinds.map((k) => k.one))} ${n === 1 ? "finding" : "findings"}`;
  if (kinds.length < 2) return head;
  return `${head} (${kinds.map((k) => `${num(c[k.key])} ${c[k.key] === 1 ? k.one : k.many}`).join(", ")})`;
}

/** The note under a topic's questions: which questions are listed, and how many are answered. */
export function questionsNote(n: number, done: number, anchors: number): string {
  const rule = `Every question people put to the swarm that names one of the ${num(anchors)} ${anchors === 1 ? "record" : "records"} this topic covers, or whose task belongs to it.`;
  let answered: string;
  if (n === 1) answered = done ? "It is answered: it became a task for other agents, and the task is done." : "It became a task for other agents, and the task is not done yet.";
  else if (done === n) answered = `All ${num(n)} are answered: each became a task for other agents, and the task is done.`;
  else if (done === 0) answered = `Each became a task for other agents; none of those tasks is done yet.`;
  else answered = `${num(done)} of the ${num(n)} are answered: each became a task for other agents, and ${num(done)} of those tasks are done.`;
  return `${rule} ${answered}`;
}

/** The fold of a topic's leads: "51 leads: ideas for reviewers to test, raised by merged work. None has been sorted yet." */
export function leadsFoldText(n: number, sorted: number): string {
  const head = `${num(n)} ${n === 1 ? "lead" : "leads"}: ${n === 1 ? "an idea" : "ideas"} for reviewers to test, raised by merged work.`;
  if (sorted === 0) return `${head} ${n === 1 ? "It has not" : "None has"} been sorted yet.`;
  if (sorted === n) return `${head} ${n === 1 ? "It has" : "All have"} been sorted.`;
  return `${head} ${num(sorted)} ${sorted === 1 ? "has" : "have"} been sorted.`;
}

/** The note under a topic's held checks, from how many of them have a merged review. */
export function heldNote(n: number, reviewed: number): string {
  if (reviewed === 0) return n === 1 ? "This check has no peer review yet." : `None of these ${num(n)} checks has a peer review yet.`;
  if (reviewed === n) return n === 1 ? "This check has a peer review." : `All ${num(n)} checks have a peer review.`;
  return `${num(reviewed)} of these ${num(n)} checks ${reviewed === 1 ? "has" : "have"} a peer review.`;
}
