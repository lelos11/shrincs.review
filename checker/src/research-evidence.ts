// Descriptive projections of merged evidence. Nothing here grants acceptance, changes credit or executes attachments.
import {
  deriveNodeAssessment, indexNodeRecords, isAmnestyPromotedGraveyard,
  type DeriveContext, type FindingOutcome, type NodeAssessment,
} from "./derive.ts";
import {
  EVIDENCE_METHODS, GRAVEYARD_REASONS,
  type EvidenceReceipt, type FindingBundle, type FindingState, type GraveyardFrontMatter,
  type GraveyardReason, type NodeStatus, type RecordFile, type RepoContent, type ReviewFrontMatter,
} from "./model.ts";

export interface ResearchEvidence {
  group: "accepted" | "pending" | "closed" | "reported" | "verified" | "disputed" | "superseded";
  basis: NodeAssessment["basis"];
  counted_reviews: number;
  /** Reviewer text. Escape on the site and envelope before sending to an agent. */
  narrower_claims?: { review_id: string; claim: string }[];
  conflicting_verdicts?: boolean;
  reproduction?: ReviewFrontMatter["reproduction"] | "mixed";
  historical_reproductions?: number;
  excluded_reproductions?: number;
  /** Methods declared by current counted reviewers. Never inferred from prose, file names or links. */
  methods?: EvidenceReceipt["method"][];
  reason_code?: GraveyardReason;
}

const CLOSED = new Set<FindingState>(["intake-rejected", "refuted", "duplicate", "withdrawn", "rescoped", "redacted"]);

/** Current scope and reproducibility are distinct from a finding's disposition. */
export function findingEvidence(bundle: FindingBundle, outcome?: FindingOutcome): ResearchEvidence {
  const state = outcome?.state ?? (bundle.withdrawal ? "withdrawn" : "in-review");
  const group = state === "accepted" ? "accepted" : CLOSED.has(state) ? "closed" : "pending";
  const counted = new Set(outcome?.reviews.filter((r) => r.counted).map((r) => r.id));
  const basis = outcome?.decided_by ? "maintainer" : outcome?.designation?.applied ? "designation"
    : group !== "pending" && state !== "withdrawn" && counted.size ? "reviews" : "none";
  if (state === "redacted") return { group, basis, counted_reviews: counted.size };

  const round = outcome?.review_round ?? bundle.finding.data.review_round ?? 1;
  const narrowed: NonNullable<ResearchEvidence["narrower_claims"]> = [];
  const methods = new Set<EvidenceReceipt["method"]>();
  const attempts = new Set<ReviewFrontMatter["reproduction"]>();
  let historical = 0;
  let excluded = 0;
  for (const { data: review } of bundle.reviews) {
    if (review.subject !== bundle.finding.data.id) continue;
    if ((review.review_round ?? 1) < round) {
      if (review.reproduction === "reproduced") historical++;
      continue;
    }
    if (!counted.has(review.id)) {
      if (review.reproduction === "reproduced") excluded++;
      continue;
    }
    attempts.add(review.reproduction);
    if (Array.isArray(review.evidence_receipts)) {
      for (const receipt of review.evidence_receipts) if (receipt) methods.add(receipt.method);
    }
    if (review.verdict === "valid-narrower" && typeof review.narrower_claim === "string" && review.narrower_claim.trim()) {
      narrowed.push({ review_id: review.id, claim: review.narrower_claim });
    }
  }
  const yes = attempts.has("reproduced");
  const no = attempts.has("not-reproduced");
  // Full and narrower support both support the finding. Preserve the narrower text separately.
  const positions = Number((outcome?.support ?? 0) > 0) + Number((outcome?.refute ?? 0) > 0)
    + Object.keys(outcome?.duplicate ?? {}).length;
  return {
    group, basis, counted_reviews: counted.size, conflicting_verdicts: positions > 1,
    narrower_claims: narrowed.sort((a, b) => a.review_id.localeCompare(b.review_id)),
    reproduction: yes && no ? "mixed" : yes ? "reproduced" : no ? "not-reproduced"
      : attempts.size === 1 && attempts.has("not-applicable") ? "not-applicable" : "not-attempted",
    historical_reproductions: historical, excluded_reproductions: excluded,
    methods: EVIDENCE_METHODS.filter((m) => methods.has(m)),
  };
}

/** Index once per snapshot. Never infer independent support from a merged file or missing policy context. */
export function graveyardEvidenceForRepo(repo: Pick<RepoContent, "reviews" | "decisions">, ctx?: DeriveContext) {
  const { reviewsBySubject, decisionsBySubject } = indexNodeRecords(repo);
  return (entry: RecordFile<GraveyardFrontMatter>, status?: NodeStatus): ResearchEvidence => {
    const d = entry.data;
    const reason = GRAVEYARD_REASONS.includes(d.reason_code) ? d.reason_code : "other";
    if (status === "deprecated" || d.deprecated || isAmnestyPromotedGraveyard(entry)) {
      return { group: "superseded", basis: "none", counted_reviews: 0, reason_code: reason };
    }
    const assessment = ctx ? deriveNodeAssessment(
      entry, reviewsBySubject.get(d.id) ?? [], ctx, [], decisionsBySubject.get(d.id) ?? [],
    ) : undefined;
    const state = status ?? assessment?.status;
    const basis = assessment?.status === state ? assessment?.basis ?? "none" : "none";
    // An accepted record describing a blocked or abandoned attempt says nothing about whether a claim held.
    const supported = state === "accepted" && basis !== "none" && basis !== "merge"
      && d.kind === "null-result" && reason === "claim-survived";
    const group = state === "rejected" || (state !== "accepted" && assessment?.disputed) ? "disputed"
      : supported ? "verified" : "reported";
    return {
      group, basis, counted_reviews: assessment?.counted_reviews ?? 0, reason_code: reason,
      ...(state === "accepted" && assessment?.disputed ? { conflicting_verdicts: true } : {}),
    };
  };
}
