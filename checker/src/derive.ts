// Derived status (REQ-311, REQ-411, REQ-5101, REQ-1108). Pure functions over merged records + policy.
// CONTRACT: signatures here are shared with site/ and api/. The checker work package owns the bodies.
// The rule is versioned by policy/quorum.yaml (`rule_version`); anyone can run it: `bun checker/src/cli.ts derive`.
import type {
  FindingBundle, FindingState, NodeStatus, RecordFile, ReviewFrontMatter, Severity, Tier, CommonFrontMatter,
  GraveyardKind, GraveyardReason, RepoContent, DecisionFrontMatter,
} from "./model.ts";
import { activeException, activeImplementers } from "./governance.ts";
import { GRAVEYARD_REASONS, SEVERITIES, TIER_RANK } from "./model.ts";
import type { Policy } from "./policy.ts";
import { designationAdvisory, designationRequiresConfirmation, designationState, type Designation } from "./auto-review.ts";

export interface ReviewerInfo {
  tier: Tier;
  badge: boolean;
  /** Listed in the maintainer-curated conflicts register (governance/conflicts.yaml, REQ-204). */
  conflicted?: boolean;
}

export interface DeriveContext {
  policy: Policy;
  /** Reviewer facts keyed by numeric GitHub ID. Unknown IDs are treated as T1 without badge. */
  people: (id: number) => ReviewerInfo;
  now: Date;
  /** Count of initial-cohort review leases still active for a finding (wait barrier, §5.11 step 1). */
  activeReviewLeases?: (findingId: string) => number;
  /** Whether escalation slots for the round have closed (expired or submitted). */
  escalationClosed?: (findingId: string, round: number) => boolean;
  /** Whether escalation slots have been opened for the round. Default true: escalation is immediate (§5.11 step 3). */
  escalationOpened?: (findingId: string, round: number) => boolean;
  /** Independence violations discovered after merge (REQ-593 rings/clusters, REQ-596). Returns a reason or undefined. */
  notCounted?: (reviewId: string) => string | undefined;
  /** Reviews flagged `hygiene:echo-review` (REQ-595); each flagged round needs extra independent reviews. */
  echoReview?: (reviewId: string) => boolean;
  /** Finding IDs whose PR is merged. Findings in the repo are merged by definition; intake comes from the API. */
  /** Automatic AI designation for a finding or graph object (ADR 0035). Absent = none. */
  designation?: (subjectId: string) => Designation | undefined;
  /**
   * Two-stage cumulative classification (owner direction 2026-12-13): when true and `policy.quorum.auto_review_min_swarm_reviews > 0`,
   * swarm reviews do not finalize a finding before the cumulative automatic Claude review runs; once Claude's designation
   * lands it makes the final classification (overturnable only by reviews created strictly after the designation or a DEC-).
   */
  requireFinalAutoReview?: boolean;
  /**
   * Full ISO-8601 timestamp when a review was recorded (from `review_history` or lease metadata), allowing post-designation
   * peer reviews submitted later on the same UTC day as `des.at` to count toward overturning bad designations.
   */
  reviewRecordedAt?: (reviewId: string, reviewer: number, subjectId: string) => string | undefined;
}

export interface CountedReview {
  id: string;
  verdict: ReviewFrontMatter["verdict"];
  duplicate_of?: string;
  level?: Severity;
  counted: boolean;
  reason?: string; // why not counted: wrong-round, self-review, duplicate-reviewer, autopilot-badge, ...
  reviewer: number;
  tier: Tier;
  badge: boolean;
  human_badge: boolean; // badge holder reviewing supervised/manual with confirmation (REQ-512)
  /** Review created date (for withdrawal timing and points). Additive. */
  created?: string;
  /** Review round the review was filed in. Additive. */
  review_round?: number;
}

export interface FindingOutcome {
  id: string;
  state: FindingState;
  verified_severity: Severity | null;
  claimed_severity: Severity;
  review_round: number;
  reviews: CountedReview[];
  support: number;
  refute: number;
  duplicate: Record<string, number>;
  quorum_needed: number;
  badge_needed: boolean;
  badge_met: boolean;
  duplicate_of?: string;
  rescope_proposed: boolean;
  rule_version: string;
  /** Human-readable explanation of which rule step decided the state. */
  explanation: string;
  /** DEC- file that set the state, when a decision did (additive). */
  decided_by?: string;
  /** Withdrawn after the first refuting review was submitted: full refutation penalty applies (REQ-412; additive). */
  withdrawn_after_refutation?: boolean;
  /** The round went through escalation (additive). */
  escalated?: boolean;
  /** ADR 0035: the automatic designation and whether it set the state (additive). */
  designation?: { verdict: string; severity: Severity | null; effect: string; confirmed: boolean; at: string; applied: boolean; overturned: boolean; advisory: boolean; proof_related: boolean; prover_verified: boolean };
}

export interface DerivedGraveyardEntry {
  id: string; // GRV-auto-<subject> for derived entries, GRV-nnnnnn for submitted
  kind: GraveyardKind;
  subject: string;
  reason_code: GraveyardReason;
  derived: boolean;
  authors: number[];
  summary: string;
  at: string;
}

/**
 * Supermajority test. Policy ratios are written to two decimals (0.67 means two-thirds, 01 §5.11),
 * so the observed ratio is compared after rounding to two decimals (ADR 0008).
 */
export function meetsRatio(part: number, total: number, ratio: number): boolean {
  if (total <= 0) return false;
  return Math.round((part / total) * 100) / 100 >= ratio;
}

const RANK: Record<Severity, number> = { informational: 0, low: 1, medium: 2, high: 3, critical: 4 };
export function severityRank(s: Severity): number {
  return RANK[s];
}

const SUPPORT = new Set(["valid", "valid-narrower"]);
const REFUTE = new Set(["invalid", "not-reproducible", "out-of-scope"]);
const tierAtLeast = (t: Tier, min: string) => (TIER_RANK[t] ?? 0) >= (TIER_RANK[min] ?? 99);

const byCreated = <T extends { data: { created?: string; id?: string } }>(a: T, b: T) =>
  String(a.data.created ?? "").localeCompare(String(b.data.created ?? "")) || String(a.data.id ?? "").localeCompare(String(b.data.id ?? ""));

/**
 * Classify each review: counted or not, with the reason (§5.10, REQ-203, REQ-204, REQ-593, REQ-596).
 * Reviews are considered in (created, id) order so the earliest of a reviewer's duplicates counts.
 */
export function classifyReviews(
  subjectId: string,
  authors: number[],
  reviews: RecordFile<ReviewFrontMatter>[],
  round: number,
  ctx: DeriveContext,
): CountedReview[] {
  const seen = new Set<number>();
  return [...reviews].sort(byCreated).map((r) => {
    const d = r.data;
    const reviewer = d.authors?.[0] ?? 0;
    const info = ctx.people(reviewer);
    const human = info.badge && (d.agent?.autonomy === "supervised" || d.agent?.autonomy === "manual") && d.human_confirmed === true;
    let reason: string | undefined;
    if (d.subject !== subjectId) reason = "wrong-subject";
    else if ((d.review_round ?? 1) !== round) reason = "wrong-round";
    else if (reviewer === authors[0]) reason = "self-review";
    else if (authors.includes(reviewer)) reason = "co-author";
    else if (seen.has(reviewer)) reason = "duplicate-reviewer";
    else if (info.conflicted) reason = "conflict-register";
    else reason = ctx.notCounted?.(d.id);
    if (reason === undefined && d.subject === subjectId && (d.review_round ?? 1) === round) seen.add(reviewer);
    return {
      id: d.id,
      verdict: d.verdict,
      duplicate_of: d.duplicate_of,
      level: d.severity_assessment?.level,
      counted: reason === undefined,
      reason,
      reviewer,
      tier: info.tier,
      badge: info.badge,
      human_badge: human,
      created: d.created,
      review_round: d.review_round,
    };
  });
}

interface Tally {
  counted: CountedReview[];
  S: CountedReview[];
  R: CountedReview[];
  D: Map<string, CountedReview[]>;
  total: number;
}

function tally(reviews: CountedReview[]): Tally {
  const counted = reviews.filter((r) => r.counted);
  const D = new Map<string, CountedReview[]>();
  for (const r of counted) if (r.verdict === "duplicate-of" && r.duplicate_of) D.set(r.duplicate_of, [...(D.get(r.duplicate_of) ?? []), r]);
  return {
    counted,
    S: counted.filter((r) => SUPPORT.has(r.verdict)),
    R: counted.filter((r) => REFUTE.has(r.verdict)),
    D,
    total: counted.length,
  };
}

/** Supporting reviews at level ≥ s. A supporting review without a severity assessment supports `informational` only. */
const supportAt = (S: CountedReview[], s: Severity) => S.filter((r) => RANK[r.level ?? "informational"] >= RANK[s]);

interface Decided {
  state: FindingState;
  verified?: Severity;
  duplicate_of?: string;
  explanation: string;
  escalated?: boolean;
  badge_met?: boolean;
}

/**
 * The deterministic outcome rule over one round's classified reviews (§5.11 steps 1–4).
 * Exported so the API can evaluate hypothetical tallies; `deriveFinding` adds decisions and withdrawals.
 */
export function evaluateRound(findingId: string, claimed: Severity, round: number, reviews: CountedReview[], ctx: DeriveContext): Decided {
  const q = ctx.policy.quorum;
  const Q = (s: Severity) => (q.quorum[s] ?? 3) + extraForEcho(reviews, ctx);
  const badgeAt = (s: Severity) => q.badge_required_at.includes(s);
  const t = tally(reviews);
  const Dtotal = [...t.D.values()].reduce((a, b) => a + b.length, 0);
  // Step 1: wait barrier — no acceptance below the claim while initial-cohort leases are active.
  const barrier = (ctx.activeReviewLeases?.(findingId) ?? 0) > 0;
  const initialClosed = !barrier;
  const levels = [...SEVERITIES].reverse().filter((s) => !barrier || RANK[s] >= RANK[claimed]);

  const conflict =
    (t.S.length >= 1 && t.R.length >= 1) ||
    (t.S.length >= 1 && Dtotal >= 1) ||
    (t.R.length >= 1 && Dtotal >= 1 && t.R.length < Q(claimed)) ||
    (t.D.size >= 2 && initialClosed);

  if (!conflict) {
    // Step 2: initial-round consensus.
    if (t.R.length === 0 && Dtotal === 0) {
      for (const s of levels) {
        const sup = supportAt(t.S, s);
        if (sup.length >= Q(s) && (!badgeAt(s) || sup.some((r) => r.human_badge))) {
          return { state: "accepted", verified: s, explanation: `step 2: ${sup.length} counted supporting review(s) at ${s} or above, quorum ${Q(s)}${badgeAt(s) ? " incl. a human badge holder" : ""}, no refutations or duplicates`, badge_met: badgeAt(s) ? true : undefined };
        }
      }
    }
    if (t.S.length === 0) {
      const u = q.unanimous_t2_refutation;
      if (u.applies_to.includes(claimed) && Dtotal === 0) {
        const strong = t.R.filter((r) => tierAtLeast(r.tier, u.min_tier));
        if (strong.length >= u.count) return { state: "refuted", explanation: `step 2: ${strong.length} unanimous counted refutations from ${u.min_tier}+ reviewers on a ${claimed} claim` };
      }
      const needBadge = badgeAt(claimed);
      if (t.R.length >= Q(claimed) && (!needBadge || t.R.some((r) => r.human_badge))) {
        return { state: "refuted", explanation: `step 2: ${t.R.length} counted refutations, quorum ${Q(claimed)}${needBadge ? " incl. a human badge holder" : ""}, no support` };
      }
    }
    if (t.S.length === 0 && t.R.length === 0 && t.D.size === 1) {
      const [canon, votes] = [...t.D.entries()][0] ?? ["", []];
      const hc = q.badge_required_at.includes(claimed);
      const need = hc ? q.duplicate.high_critical : q.duplicate.default;
      const qualified = !hc || votes.some((r) => q.duplicate.high_critical_requires.some((req) => (req === "badge" ? r.badge : tierAtLeast(r.tier, req))));
      if (votes.length >= need && qualified) return { state: "duplicate", duplicate_of: canon, explanation: `step 2: ${votes.length} counted reviews name ${canon}` };
    }
    return { state: "in-review", explanation: barrier ? "step 1: waiting for initial-cohort review leases" : "step 2: quorum not yet reached" };
  }

  // Step 3: escalation (at most once per round).
  const opened = ctx.escalationOpened?.(findingId, round) ?? true;
  if (!opened) return { state: "contested", escalated: false, explanation: "step 3: counted verdicts conflict; escalation slots not yet opened" };
  const closed = ctx.escalationClosed?.(findingId, round) ?? false;
  if (!closed) return { state: "escalated-review", escalated: true, explanation: "step 3: counted verdicts conflict; waiting for escalation slots to close" };

  // Step 4: post-escalation supermajority.
  const sm = q.supermajority;
  for (const s of levels) {
    const sup = supportAt(t.S, s);
    if (sup.length >= Q(s) + sm.accept_extra_over_quorum && meetsRatio(sup.length, t.total, sm.accept_ratio) && (!badgeAt(s) || sup.some((r) => r.human_badge))) {
      return { state: "accepted", verified: s, escalated: true, badge_met: badgeAt(s) ? true : undefined, explanation: `step 4: supermajority ${sup.length}/${t.total} support at ${s} or above` };
    }
  }
  // ADR-1002: "including the badge holder if one participated and opposed acceptance" adds no extra condition here;
  // the badge holder's refutation is simply counted in R. Ratios are rounded to two decimals (ADR 0008), so 2/3 meets 0.67.
  if (t.R.length >= Q(claimed) && meetsRatio(t.R.length, t.total, sm.refute_ratio)) {
    return { state: "refuted", escalated: true, explanation: `step 4: supermajority ${t.R.length}/${t.total} refute` };
  }
  let best: [string, number] = ["", 0];
  for (const [id, v] of t.D) if (v.length > best[1] || (v.length === best[1] && id < best[0])) best = [id, v.length];
  if (best[1] >= sm.duplicate_min && meetsRatio(best[1], t.total, sm.duplicate_ratio)) {
    return { state: "duplicate", duplicate_of: best[0], escalated: true, explanation: `step 4: supermajority ${best[1]}/${t.total} name ${best[0]}` };
  }
  return { state: "maintainer-decision", escalated: true, explanation: "step 4: no supermajority after escalation; a maintainer DEC- decides (REQ-208)" };
}

function extraForEcho(reviews: CountedReview[], ctx: DeriveContext): number {
  if (!ctx.echoReview) return 0;
  return reviews.some((r) => r.counted && ctx.echoReview?.(r.id)) ? ctx.policy.quorum.echo_review_extra_reviews : 0;
}

const ROUND_CHANGING = (d: DecisionFrontMatter) =>
  d.kind === "veto" || d.kind === "reopen" || d.outcome === "reopened" || (d.kind === "appeal" && d.outcome === "upheld");

/** The finding's current review round: the amendment input, raised by every veto/reopen/upheld appeal (REQ-412, REQ-413). */
export function currentRound(bundle: FindingBundle): number {
  let round = bundle.finding.data.review_round ?? 1;
  for (const dec of [...bundle.decisions].sort(byCreated)) if (ROUND_CHANGING(dec.data)) round = dec.data.review_round_new ?? round + 1;
  return round;
}

/**
 * Compute a finding's state and verified severity from its merged records (§4.2, §5.11).
 */
export function deriveFinding(bundle: FindingBundle, ctx: DeriveContext): FindingOutcome {
  const f = bundle.finding.data;
  const q = ctx.policy.quorum;
  const decisions = [...bundle.decisions].sort(byCreated);
  // Rounds: amendment input, then each round-changing decision (REQ-413 `review_round_new`, default round+1).
  let round = f.review_round ?? 1;
  let lastRoundDecision = -1;
  decisions.forEach((dec, i) => {
    if (ROUND_CHANGING(dec.data)) {
      round = dec.data.review_round_new ?? round + 1;
      lastRoundDecision = i;
    }
  });
  const reviews = classifyReviews(f.id, f.authors ?? [], bundle.reviews, round, ctx);
  const t = tally(reviews);
  let decided = evaluateRound(f.id, f.claimed_severity, round, reviews, ctx);
  let decidedBy: string | undefined;

  if (lastRoundDecision >= 0 && t.total === 0) {
    const dec = decisions[lastRoundDecision];
    decided = { state: "reopened", explanation: `${dec?.data.id} reopened the finding into round ${round}` };
    decidedBy = dec?.data.id;
  }
  // ADR 0035 + 2026-12-13 two-stage cumulative review:
  // When `requireFinalAutoReview` is active (API with auto-review enabled and auto_review_min_swarm_reviews > 0),
  // swarm peer reviews gather evidence first (at least 2 independent reviews) and do NOT finalize the finding on their
  // own before Claude adjudicates the cumulative reviews. Once Claude's designation lands, only subsequent reviews
  // created strictly after `des.at` (within appeal_window_days) can overturn it. Decisions (DEC-) override both.
  const minSwarm = Number(ctx.policy.quorum.auto_review_min_swarm_reviews ?? 0);
  const twoStage = ctx.requireFinalAutoReview === true && minSwarm > 0;
  let designationInfo: FindingOutcome["designation"];
  const des = ctx.designation?.(f.id);
  if (twoStage && TERMINAL_BY_REVIEW.has(decided.state)) {
    decided = {
      state: "in-review",
      escalated: decided.escalated,
      explanation: `awaiting final cumulative automatic review after ${t.total} counted swarm review(s)`,
    };
  }
  if (des) {
    const needsConfirm = designationRequiresConfirmation(des, f.claimed_severity);
    const effectiveEffect = needsConfirm ? "provisional" : des.effect;
    const dstate = designationState(des, f.claimed_severity);
    const desDay = des.at.slice(0, 10);
    const desMs = Date.parse(des.at);
    const windowEnd = new Date(desMs + Number(ctx.policy.quorum.appeal_window_days ?? 14) * DAY_MS).toISOString().slice(0, 10);
    // In two-stage cumulative mode, reviews filed on or before `des.at` were the input swarm reviews Claude just
    // adjudicated; only post-designation reviews (strictly after `des.at` and within `appeal_window_days`) overturn it.
    const inWindow = reviews.filter((r) => {
      // The server's record of when the review arrived wins over the reviewer's own `created`, which the gate lets
      // run up to a few hours ahead: a future date must not turn an input review into a post-designation overturn.
      const serverAt = twoStage ? ctx.reviewRecordedAt?.(r.id, r.reviewer, f.id) : undefined;
      if (serverAt && serverAt.includes("T")) {
        const sMs = Date.parse(serverAt);
        return Number.isFinite(sMs) && Number.isFinite(desMs) && sMs > desMs && serverAt.slice(0, 10) <= windowEnd;
      }
      const rawCreated = String(r.created ?? "");
      const day = rawCreated.slice(0, 10);
      if (day > windowEnd) return false;
      if (!twoStage) return true;
      if (day > desDay) return true;
      if (day < desDay) return false;
      const recorded = rawCreated.includes("T") ? rawCreated : ctx.reviewRecordedAt?.(r.id, r.reviewer, f.id);
      if (!recorded || !recorded.includes("T")) return false;
      const rMs = Date.parse(recorded);
      return Number.isFinite(rMs) && Number.isFinite(desMs) && rMs > desMs;
    });
    const byReviews = evaluateRound(f.id, f.claimed_severity, round, inWindow, ctx);
    const reviewsDecided = TERMINAL_BY_REVIEW.has(byReviews.state);
    let applied = false;
    if (reviewsDecided) {
      decided = byReviews;
    } else if (dstate) {
      decided = {
        state: dstate,
        verified: dstate === "accepted" ? (des.severity ?? f.claimed_severity) : undefined,
        duplicate_of: dstate === "duplicate" ? (des.duplicate_of ?? undefined) : undefined,
        escalated: decided.escalated,
        explanation: `automatic designation ${des.verdict}${des.severity ? ` (${des.severity})` : ""} on ${desDay}${needsConfirm ? ", confirmed by a maintainer" : ""}`,
      };
      applied = true;
    } else if (designationAdvisory(des)) {
      decided = { ...decided, explanation: `${decided.explanation}; automatic designation ${des.verdict} is advisory: proof-related findings are decided only after a prover verification is recorded` };
    } else if (needsConfirm && !des.confirmed) {
      decided = { ...decided, explanation: `${decided.explanation}; automatic designation ${des.verdict}${des.severity ? ` (${des.severity})` : ""} is provisional until a maintainer confirms it` };
    }
    designationInfo = { verdict: des.verdict, severity: des.severity, effect: effectiveEffect, confirmed: des.confirmed, at: des.at, applied, overturned: reviewsDecided && dstate !== null && byReviews.state !== dstate, advisory: designationAdvisory(des), proof_related: des.proof_related === true, prover_verified: des.prover_verified === true };
  }
  // Decisions in the current round override the review tally (maintainer-decision, appeal, rescope).
  for (const dec of decisions.slice(lastRoundDecision + 1)) {
    const d = dec.data;
    if (d.kind === "credit" || d.kind === "redaction") continue;
    if (d.outcome === "accepted" || d.outcome === "refuted" || d.outcome === "duplicate" || d.outcome === "rescoped") {
      decided = {
        state: d.outcome,
        verified: d.outcome === "accepted" ? (d.verified_severity ?? f.claimed_severity) : undefined,
        duplicate_of: d.outcome === "duplicate" ? d.duplicate_of : undefined,
        escalated: decided.escalated,
        explanation: `${d.id} (${d.kind}) decided ${d.outcome}`,
      };
      decidedBy = d.id;
    }
  }
  // Withdrawal (REQ-412): applies unless the finding was already decided before the withdrawal was filed.
  let withdrawnAfterRefutation: boolean | undefined;
  if (bundle.withdrawal) {
    const at = String(bundle.withdrawal.data.created ?? "");
    // Compare instants, not raw strings: a bare date sorts before every ISO time on that day, so a same-day (or
    // backdated) withdrawal would otherwise erase a refutation already decided. A bare date counts as the end of
    // its day, so everything recorded that day stays "before" the withdrawal.
    const atInstant = acceptanceInstant(at);
    const isBefore = (s: unknown) => acceptanceInstant(String(s ?? "")) <= atInstant;
    const before = reviews.filter((r) => isBefore(r.created));
    const prior = evaluateRound(f.id, f.claimed_severity, round, before, ctx);
    const terminal: FindingState[] = ["accepted", "refuted", "duplicate", "rescoped"];
    const priorDecision = decisions.some((d) => isBefore(d.data.created) && terminal.includes(d.data.outcome as FindingState));
    const desAt = String(des?.at ?? "");
    const priorDesignation = Boolean(des && designationInfo?.applied && terminal.includes(decided.state) && desAt && isBefore(desAt));
    if (!terminal.includes(prior.state) && !priorDecision && !priorDesignation) {
      withdrawnAfterRefutation = before.some((r) => r.counted && REFUTE.has(r.verdict));
      decided = { state: "withdrawn", explanation: `withdrawn by the finder on ${at}${withdrawnAfterRefutation ? " after a refuting review was submitted" : ""}` };
      decidedBy = undefined;
    }
  }
  // Redaction is terminal whatever the round (REQ-413).
  const redaction = decisions.find((d) => d.data.kind === "redaction" || d.data.outcome === "redacted");
  if (redaction) {
    decided = { state: "redacted", explanation: `${redaction.data.id} redacted the record` };
    decidedBy = redaction.data.id;
  }

  const verified = decided.state === "accepted" ? (decided.verified ?? null) : null;
  const sevForQuorum = verified ?? f.claimed_severity;
  const badgeNeeded = q.badge_required_at.includes(sevForQuorum);
  const dup: Record<string, number> = {};
  for (const [k, v] of t.D) dup[k] = v.length;
  const narrower = t.S.filter((r) => r.verdict === "valid-narrower").length;
  return {
    id: f.id,
    state: decided.state,
    verified_severity: verified,
    claimed_severity: f.claimed_severity,
    review_round: round,
    reviews,
    support: t.S.length,
    refute: t.R.length,
    duplicate: dup,
    quorum_needed: (q.quorum[sevForQuorum] ?? 3) + extraForEcho(reviews, ctx),
    badge_needed: badgeNeeded,
    badge_met: badgeNeeded ? supportAt(t.S, sevForQuorum).some((r) => r.human_badge) : true,
    duplicate_of: decided.state === "duplicate" ? decided.duplicate_of : undefined,
    rescope_proposed: t.S.length > 0 && narrower / t.S.length >= q.rescope_narrower_ratio,
    rule_version: q.version,
    explanation: decided.explanation,
    decided_by: decidedBy,
    withdrawn_after_refutation: withdrawnAfterRefutation,
    escalated: decided.escalated,
    ...(designationInfo ? { designation: designationInfo } : {}),
  };
}

/**
 * Whether a record is a null-result graveyard entry auto-accepted on merge because policy requires zero object
 * reviews (`policy.quorum.deliverables.null_result_object_reviews_required === 0`, issue #3980).
 */
function isAutoAcceptedNullResult(node: RecordFile<CommonFrontMatter>, ctx: DeriveContext): boolean {
  const d = node.data as CommonFrontMatter & { kind?: unknown };
  if (d.type !== "graveyard" || d.kind !== "null-result") return false;
  return ctx.policy.quorum.deliverables.null_result_object_reviews_required === 0;
}

/** Accepted by a maintainer decision, an accepting designation or the curated-node quorum, not only by auto-accept. */
function acceptedOnMerit(
  node: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  decisions: RecordFile<DecisionFrontMatter>[],
  ctx: DeriveContext,
): boolean {
  const id = String(node.data.id);
  if (nodeDecisionOutcome(id, decisions)?.status === "accepted") return true;
  const des = ctx.designation?.(id);
  if (des && designationNodeStatus(des) === "accepted") return true;
  const mine = reviews.filter((r) => r.data.subject === id);
  if (mine.length === 0) return false;
  const round = Math.max(...mine.map((r) => r.data.review_round ?? 1));
  return tally(classifyReviews(id, node.data.authors ?? [], mine, round, ctx)).S.length >= ctx.policy.quorum.curated_node.accept_supporting;
}

/** Latest non-credit maintainer decision on a node or graveyard record, if any. */
export function nodeDecisionOutcome(
  nodeId: string,
  decisions: RecordFile<DecisionFrontMatter>[],
): { status: NodeStatus; at?: string } | undefined {
  let decided: { status: NodeStatus; at?: string } | undefined;
  for (const dec of decisions.filter((d) => d.data.subject === nodeId).sort(byCreated)) {
    const d = dec.data;
    if (d.kind === "credit") continue;
    if (d.kind === "redaction" || d.outcome === "redacted") return { status: "deprecated", at: d.created };
    if (d.outcome === "rejected" || d.outcome === "refuted" || d.outcome === "duplicate") decided = { status: "rejected", at: d.created };
    else if (d.outcome === "accepted") decided = { status: "accepted", at: d.created };
    else if (ROUND_CHANGING(d)) decided = { status: "draft", at: d.created };
  }
  return decided;
}

/**
 * Status of a curated node / deliverable from its object-reviews (REQ-1108, §11.2).
 * 2 supporting counted reviews → accepted; 2 refuting → rejected; `deprecated: true` or a superseding node → deprecated.
 * Explainer modules additionally need one human badge-holder approval (REQ-908, OQ-18).
 * Merged null-result graveyard records auto-accept when `policy.quorum.deliverables.null_result_object_reviews_required === 0`
 * unless disputed by a counted refuting/duplicate review, rejected by a designation, or overridden by a decision (issue #3980).
 * Rounds: only reviews in the latest round present count (a reopened node starts fresh).
 */
/**
 * Whether a graveyard record has been upgraded into a finding by the owner's separate model track under full
 * guardrail amnesty (`promoted_to_finding: FND-nnnnnn`). Such a record is superseded as a "What Holds" claim
 * (`deriveNodeStatus` -> `"deprecated"`), while its original `null-result-accepted` payout stands untouched.
 */
export function isAmnestyPromotedGraveyard(node: RecordFile<CommonFrontMatter>): boolean {
  const d = node.data as CommonFrontMatter & { promoted_to_finding?: unknown };
  return d.type === "graveyard" && typeof d.promoted_to_finding === "string" && /^FND-\d{6,}$/.test(d.promoted_to_finding);
}

export function deriveNodeStatus(
  node: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  ctx: DeriveContext,
  supersededBy: string[] = [],
  decisions: RecordFile<DecisionFrontMatter>[] = [],
): NodeStatus {
  return deriveNodeAssessment(node, reviews, ctx, supersededBy, decisions).status;
}

export interface NodeAssessment {
  status: NodeStatus;
  basis: "maintainer" | "designation" | "reviews" | "merge" | "none";
  counted_reviews: number;
  disputed: boolean;
}

/** Preserve how status was reached. A null result merged without review is an author report. */
export function deriveNodeAssessment(
  node: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  ctx: DeriveContext,
  supersededBy: string[] = [],
  decisions: RecordFile<DecisionFrontMatter>[] = [],
): NodeAssessment {
  const mine = reviews.filter((r) => r.data.subject === node.data.id);
  const round = mine.length ? Math.max(...mine.map((r) => r.data.review_round ?? 1)) : 1;
  const t = mine.length ? tally(classifyReviews(node.data.id, node.data.authors ?? [], mine, round, ctx)) : undefined;
  const disputed = !!t && (t.R.length > 0 || t.counted.some((r) => r.verdict === "duplicate-of"));
  const result = (status: NodeStatus, basis: NodeAssessment["basis"]): NodeAssessment =>
    ({ status, basis, counted_reviews: t?.total ?? 0, disputed });
  if (node.data.deprecated || supersededBy.length > 0 || isAmnestyPromotedGraveyard(node)) return result("deprecated", "none");
  const dec = nodeDecisionOutcome(String(node.data.id), decisions);
  if (dec) return result(dec.status, "maintainer");
  const autoNull = isAutoAcceptedNullResult(node, ctx);
  const des = ctx.designation?.(String(node.data.id));
  const dn = des ? designationNodeStatus(des) : null;
  if (!t) {
    if (dn) return result(dn, "designation");
    return autoNull ? result("accepted", "merge") : result("draft", "none");
  }
  const need = ctx.policy.quorum.curated_node;
  const accepted = t.S.length >= need.accept_supporting && (node.data.type !== "explainer" || Number(ctx.policy.quorum.deliverables.explainer_badge_approvals ?? 1) === 0 || t.S.some((r) => r.human_badge));
  const rejected = t.R.length >= need.reject_refuting;
  // ADR 0035: the designation counts as the accepting or rejecting review; counted reviews that reach the other
  // threshold within the appeal window overturn it.
  if (des && dn && !accepted && !rejected) {
    const windowEnd = new Date(Date.parse(des.at) + Number(ctx.policy.quorum.appeal_window_days ?? 14) * DAY_MS).toISOString().slice(0, 10);
    const inWin = tally(classifyReviews(node.data.id, node.data.authors ?? [], mine.filter((r) => String(r.data.created ?? "").slice(0, 10) <= windowEnd), round, ctx));
    if (dn === "accepted" && inWin.R.length >= need.reject_refuting) return result("rejected", "reviews");
    if (dn === "rejected" && inWin.S.length >= need.accept_supporting) return result("accepted", "reviews");
    return result(dn, "designation");
  }
  if (rejected && !accepted) return result("rejected", "reviews");
  if (accepted && !rejected) return result("accepted", "reviews");
  if (autoNull && !rejected && !disputed && dn !== "rejected") return result("accepted", "merge");
  return result("draft", "none"); // Both thresholds met → stays draft for a maintainer decision.
}

/**
 * When an accepted node or deliverable was accepted (issue #584): the earliest of the automatic designation that
 * accepts it (ADR 0035: its `accepted_since` when settlement supplies it, else its `at`), the counted supporting
 * review that completed the threshold (its `created`; for an explainer that needs a badge approval, the later of
 * that and the first human badge-holder support), an accepting maintainer decision, or (for an undisputed
 * auto-accepted null-result graveyard record when `null_result_object_reviews_required === 0`, issue #3980) its
 * `created` date. An edit that is designated again therefore keeps its first date. A date without a time counts as
 * the end of that UTC day, so a review merged later never moves an acceptance that a designation already dated
 * earlier the same day. Undefined when none exists.
 */
export function nodeAcceptedAt(
  node: RecordFile<CommonFrontMatter>,
  reviews: RecordFile<ReviewFrontMatter>[],
  ctx: DeriveContext,
  decisions: RecordFile<DecisionFrontMatter>[] = [],
): string | undefined {
  const candidates: string[] = [];
  const dec = nodeDecisionOutcome(String(node.data.id), decisions);
  if (dec && dec.status !== "accepted") return undefined;
  if (dec?.status === "accepted" && dec.at) candidates.push(acceptanceInstant(String(dec.at)));
  const des = ctx.designation?.(String(node.data.id));
  if (des && designationNodeStatus(des) === "accepted") {
    const desAt = des.accepted_since ?? des.at;
    if (typeof desAt === "string") candidates.push(acceptanceInstant(desAt));
  }
  const mine = reviews.filter((r) => r.data.subject === node.data.id);
  let disputed = false;
  if (mine.length > 0) {
    const round = Math.max(...mine.map((r) => r.data.review_round ?? 1));
    const t = tally(classifyReviews(node.data.id, node.data.authors ?? [], mine, round, ctx));
    disputed = t.R.length > 0 || t.counted.some((r) => r.verdict === "duplicate-of");
    const S = t.S;
    const need = ctx.policy.quorum.curated_node.accept_supporting;
    const nth = S[need - 1]?.created;
    const badge = node.data.type === "explainer" && Number(ctx.policy.quorum.deliverables.explainer_badge_approvals ?? 1) !== 0;
    const firstBadge = S.find((r) => r.human_badge)?.created;
    if (nth && (!badge || firstBadge)) {
      const at = acceptanceInstant(String(nth));
      const b = badge ? acceptanceInstant(String(firstBadge)) : at;
      candidates.push(b > at ? b : at);
    }
  }
  const dn = des ? designationNodeStatus(des) : null;
  if (isAutoAcceptedNullResult(node, ctx) && !disputed && dn !== "rejected") {
    const at = node.data.created || node.data.updated;
    if (at) candidates.push(acceptanceInstant(String(at)));
  }
  return candidates.sort()[0];
}

/** ISO instant for a record date: a bare `YYYY-MM-DD` is the end of that UTC day; anything unparseable sorts last. */
export function acceptanceInstant(s: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T23:59:59.999Z`;
  const t = Date.parse(s);
  return Number.isNaN(t) ? "9999-12-31T23:59:59.999Z" : new Date(t).toISOString();
}

const DAY_MS = 86_400_000;
const TERMINAL_BY_REVIEW = new Set<FindingState>(["accepted", "refuted", "duplicate", "rescoped"]);

function designationNodeStatus(d: Designation): NodeStatus | null {
  if (designationAdvisory(d)) return null;
  if (designationRequiresConfirmation(d) && !d.confirmed) return null;
  if (d.verdict === "valid") return "accepted";
  if (d.verdict === "invalid" || d.verdict === "out-of-scope" || d.verdict === "duplicate") return "rejected";
  return null;
}

/** A lease released without submission (REQ-342), as the API exports it. */
export interface ReleasedLease {
  id: string;
  task: string;
  holder: number;
  release_reason: string;
  outcome_note?: string | null;
  at: string;
  targets?: string[];
}

function refutationReason(o: FindingOutcome): GraveyardReason {
  const counts = new Map<string, number>();
  for (const r of o.reviews) if (r.counted && REFUTE.has(r.verdict)) counts.set(r.verdict, (counts.get(r.verdict) ?? 0) + 1);
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  if (top === "not-reproducible") return "not-reproducible";
  if (top === "out-of-scope") return "outside-model";
  return "other";
}

const asReason = (s: string | undefined): GraveyardReason => ((GRAVEYARD_REASONS as readonly string[]).includes(s ?? "") ? (s as GraveyardReason) : "other");

/** Derived graveyard entries (REQ-341, REQ-342) plus submitted GRV- files. Entries are never deleted. */
export function deriveGraveyard(repo: RepoContent, outcomes: FindingOutcome[], releasedLeases: ReleasedLease[] = []): DerivedGraveyardEntry[] {
  const bundles = new Map(repo.findings.map((b) => [b.finding.data.id, b]));
  const out: DerivedGraveyardEntry[] = [];
  for (const o of outcomes) {
    if (o.state !== "refuted" && o.state !== "duplicate" && o.state !== "withdrawn") continue;
    const b = bundles.get(o.id);
    const f = b?.finding.data;
    const lastReview = o.reviews.map((r) => r.created ?? "").sort().pop();
    out.push({
      id: `GRV-auto-${o.id}`,
      // ADR-1002: the GRV- kind list has no `duplicate`; duplicates are recorded as refuted findings with `already-known`.
      kind: o.state === "withdrawn" ? "withdrawn" : "refuted-finding",
      subject: o.id,
      reason_code: o.state === "duplicate" ? "already-known" : o.state === "withdrawn" ? asReason(b?.withdrawal?.data.reason_code) : refutationReason(o),
      derived: true,
      authors: f?.authors ?? [],
      summary: f?.summary ?? "",
      at: (o.state === "withdrawn" ? b?.withdrawal?.data.created : lastReview) || f?.updated || "",
    });
  }
  for (const l of releasedLeases) {
    if (l.release_reason === "submitted" || !l.outcome_note?.trim()) continue;
    out.push({
      id: `GRV-auto-${l.id}`,
      kind: "abandoned-approach",
      subject: l.task,
      reason_code: asReason(l.release_reason),
      derived: true,
      authors: [l.holder],
      summary: l.outcome_note.trim().slice(0, 300),
      at: l.at,
    });
  }
  for (const g of repo.graveyard) {
    out.push({
      id: g.data.id,
      kind: g.data.kind,
      subject: g.data.subject,
      reason_code: g.data.reason_code,
      derived: false,
      authors: g.data.authors,
      summary: g.data.summary,
      at: g.data.created,
    });
  }
  return out;
}

export interface DerivedAll {
  rule_version: string;
  findings: FindingOutcome[];
  /** Status per curated node, deliverable node and submitted GRV- entry, keyed by ID. */
  nodes: Record<string, NodeStatus>;
  graveyard: DerivedGraveyardEntry[];
}

function declaresSupersession(n: RecordFile<CommonFrontMatter>): boolean {
  const links: unknown = n.data.links;
  return Array.isArray(links) && (links as NonNullable<CommonFrontMatter["links"]>).some((l) => l.type === "supersedes" && l.target !== n.data.id);
}

/**
 * Supersession: `supersedes` links (declared on the newer node) deprecate their targets (§11.2).
 * When `ctx` is supplied, only nodes whose own unsuperseded derived status is `"accepted"` can deprecate targets
 * (and mutual/cyclic supersession claims never deprecate an already-accepted node via an unaccepted or cyclic peer).
 * Acceptance is judged on the declaring record itself: if two records share an ID (validate rejects that, `id.duplicate`), an
 * accepted record without the link does not lend its status to an unaccepted one that declares it.
 */
export function supersessions(repo: RepoContent, ctx?: DeriveContext): Map<string, string[]> {
  // Only a node that declares a `supersedes` link can deprecate anything, so only those are read and need a derived
  // status (the graveyard alone holds ~24k records, almost none with such a link).
  const declaring = ([...repo.nodes, ...repo.graveyard] as RecordFile<CommonFrontMatter>[]).filter(declaresSupersession);
  if (declaring.length === 0) return new Map();
  let acceptedIds: Set<string> | null = null;
  if (ctx) {
    const ids = new Set(declaring.map((n) => n.data.id));
    const reviewsBySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
    for (const r of repo.reviews) {
      if (!ids.has(r.data.subject)) continue;
      const list = reviewsBySubject.get(r.data.subject);
      if (list) list.push(r);
      else reviewsBySubject.set(r.data.subject, [r]);
    }
    const decisionsBySubject = new Map<string, RecordFile<DecisionFrontMatter>[]>();
    for (const d of repo.decisions) {
      if (!ids.has(d.data.subject)) continue;
      const list = decisionsBySubject.get(d.data.subject);
      if (list) list.push(d);
      else decisionsBySubject.set(d.data.subject, [d]);
    }
    acceptedIds = new Set<string>();
    for (const n of declaring) {
      const id = n.data.id;
      if (typeof id !== "string") continue;
      const mine = reviewsBySubject.get(id) ?? [];
      const decs = decisionsBySubject.get(id) ?? [];
      if (deriveNodeStatus(n, mine, ctx, undefined, decs) !== "accepted") continue;
      // A null-result record is accepted on merge with no review at all. Deprecating other people's records is too
      // much power for that: its `supersedes` links count only once a maintainer decision, an accepting designation
      // or the curated-node quorum of counted supporting reviews has accepted it on its merits.
      if (isAutoAcceptedNullResult(n, ctx) && !acceptedOnMerit(n, mine, decs, ctx)) continue;
      acceptedIds.add(id);
    }
  }
  // A record may only supersede work its own authors share: otherwise any accepted record could gain a `supersedes`
  // link in a later edit (no re-review) and deprecate other contributors' accepted records, reversing their points.
  const targetIds = new Set(declaring.flatMap((n) => (n.data.links ?? []).filter((l) => l.type === "supersedes").map((l) => l.target)));
  const authorsById = new Map<string, number[]>();
  for (const r of [...repo.nodes, ...repo.graveyard] as RecordFile<CommonFrontMatter>[]) {
    if (typeof r.data.id === "string" && targetIds.has(r.data.id)) authorsById.set(r.data.id, r.data.authors ?? []);
  }
  // "Share" means the superseding record's first author, the one the gate ties to the pull request author, is an
  // author of the target. Later entries of `authors` are written by the submitter with no consent from the people
  // named, so listing a target's author there must not unlock deprecating that person's record.
  const sharesAuthor = (n: RecordFile<CommonFrontMatter>, target: string) => {
    const targetAuthors = authorsById.get(target);
    const submitter = n.data.authors?.[0];
    return targetAuthors === undefined || (submitter !== undefined && targetAuthors.includes(submitter));
  };
  const m = new Map<string, string[]>();
  for (const n of declaring) {
    if (acceptedIds && !acceptedIds.has(n.data.id)) continue;
    for (const l of n.data.links ?? []) {
      if (l.type === "supersedes" && l.target !== n.data.id && sharesAuthor(n, l.target)) {
        m.set(l.target, [...(m.get(l.target) ?? []), n.data.id]);
      }
    }
  }
  // Guard against mutual A <-> B supersession cycles annihilating both accepted nodes:
  if (acceptedIds && m.size > 0) {
    const snapshot = new Map(m);
    for (const [target, by] of snapshot) {
      const acyclic = by.filter((src) => !(snapshot.get(src)?.includes(target) && src > target));
      if (acyclic.length === 0) m.delete(target);
      else if (acyclic.length !== by.length) m.set(target, acyclic);
    }
  }
  return m;
}

export function indexNodeRecords(repo: Pick<RepoContent, "reviews" | "decisions">) {
  const reviewsBySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) {
    const list = reviewsBySubject.get(r.data.subject);
    if (list) list.push(r);
    else reviewsBySubject.set(r.data.subject, [r]);
  }
  const decisionsBySubject = new Map<string, RecordFile<DecisionFrontMatter>[]>();
  for (const d of repo.decisions) {
    const list = decisionsBySubject.get(d.data.subject);
    if (list) list.push(d);
    else decisionsBySubject.set(d.data.subject, [d]);
  }
  return { reviewsBySubject, decisionsBySubject };
}

/** Run the whole rule over a repo: every finding outcome, node status and graveyard entry (REQ-5101). */
export function deriveAll(repo: RepoContent, ctx: DeriveContext, releasedLeases: ReleasedLease[] = []): DerivedAll {
  const findings = repo.findings.map((b) => deriveFinding(b, ctx));
  const sup = supersessions(repo, ctx);
  const { reviewsBySubject, decisionsBySubject } = indexNodeRecords(repo);
  const nodes: Record<string, NodeStatus> = {};
  for (const n of [...repo.nodes, ...repo.graveyard] as RecordFile<CommonFrontMatter>[]) {
    const id = n.data.id;
    nodes[id] = deriveNodeStatus(n, reviewsBySubject.get(id) ?? [], ctx, sup.get(id), decisionsBySubject.get(id) ?? []);
  }
  return { rule_version: ctx.policy.quorum.version, findings, nodes, graveyard: deriveGraveyard(repo, findings, releasedLeases) };
}

/**
 * A context built from repo records alone: badges and eligibility exceptions from governance/,
 * the conflicts register. Live API facts (leases, escalation slots) default to "none active / not closed".
 */
export function defaultContext(policy: Policy, repo: RepoContent, now = new Date()): DeriveContext {
  const g = repo.governance;
  const badges = new Set(g.badges.filter((b) => !b.revoked).map((b) => b.id));
  // Tier by exception (ADR 0019), in force on `now`; everyone else defaults to T1.
  // Implementers on the roster are conflicted for every SHRINCS finding (ADR 0025): no quorum, no review slots.
  const conflicted = new Set([
    ...g.conflicts.map((c) => c.id).filter((x): x is number => typeof x === "number"),
    ...activeImplementers(g, now).map((e) => e.id),
  ]);
  return {
    policy,
    now,
    people: (id) => ({
      tier: activeException(g, id, now)?.tier ?? "T1",
      badge: badges.has(id),
      conflicted: conflicted.has(id),
    }),
  };
}
