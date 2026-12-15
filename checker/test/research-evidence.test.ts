import { describe, expect, it } from "vitest";
import { deriveFinding, deriveNodeStatus } from "../src/derive.ts";
import { buildKnowledgeAtlas } from "../src/knowledge-web.ts";
import type { EvidenceReceipt, GraveyardFrontMatter } from "../src/model.ts";
import { findingEvidence, graveyardEvidenceForRepo } from "../src/research-evidence.ts";
import { validateRecord } from "../src/schema.ts";
import { streamChecksWhileLoading, validateContent } from "../src/validate.ts";
import { bundle, common, ctx, decisionRec, emptyRepo, findingData, policy, rec, reviewRec } from "./fixtures.ts";

const finding = "FND-000001";
const hold = "GRV-000001";
const pins = [{ pin: "PIN-R0-bip", path: "guide.md", lines: "6-7" }];
const receipt: EvidenceReceipt = {
  claim: "Only the first entry is considered.", method: "source", pin_index: 0, result: "supports",
  limitations: "The second page was not checked.",
};
const entry = (extra: Partial<GraveyardFrontMatter> = {}) => rec(`graveyard/${hold}.md`, {
  ...common(hold, "graveyard"), kind: "null-result", subject: "SPC-root", reason_code: "claim-survived",
  what_was_tried: "First entry.", where_it_broke: "No other pages.", ...extra,
} as GraveyardFrontMatter);

describe("finding evidence", () => {
  it("separates current counted attempts, narrower statements and conflicting positions from other reports", () => {
    const narrow = reviewRec(finding, 2, "valid-narrower", "medium", {
      narrower_claim: "Only on the first page.", review_round: 2, reproduction: "reproduced", evidence_receipts: [receipt],
    });
    const b = bundle(findingData(finding, { review_round: 2 }), [
      reviewRec(finding, 3, "valid-narrower", "medium", { review_round: 1, reproduction: "reproduced" }),
      reviewRec(finding, 1, "valid-narrower", "medium", { review_round: 2, reproduction: "reproduced" }),
      narrow,
      reviewRec(finding, 4, "invalid", "medium", { review_round: 2, reproduction: "not-reproduced" }),
    ]);
    const context = ctx();
    const e = findingEvidence(b, deriveFinding(b, context));
    expect(e).toMatchObject({
      group: "pending", counted_reviews: 2, narrower_claims: [{ review_id: narrow.data.id, claim: narrow.data.narrower_claim }],
      methods: ["source"], conflicting_verdicts: true, reproduction: "mixed", historical_reproductions: 1, excluded_reproductions: 1,
    });
    const atlas = buildKnowledgeAtlas(emptyRepo({ findings: [b] }), { ctx: context });
    expect(atlas.records.get(finding)).toMatchObject({ reproduction: "mixed", evidence_summary: e });
    b.reviews = b.reviews.slice(0, 2);
    expect(findingEvidence(b, deriveFinding(b, context))).toMatchObject({
      counted_reviews: 0, narrower_claims: [], methods: [], reproduction: "not-attempted",
    });
  });

  it("keeps disposition separate from reproduction and hides redacted claims", () => {
    const b = bundle(findingData(finding), [reviewRec(finding, 2, "valid-narrower")], [decisionRec(finding, { outcome: "accepted" })]);
    expect(findingEvidence(b, deriveFinding(b, ctx()))).toMatchObject({ group: "accepted", basis: "maintainer", reproduction: "not-applicable" });
    b.decisions.push(decisionRec(finding, { kind: "redaction", outcome: "redacted" }));
    expect(findingEvidence(b, deriveFinding(b, ctx()))).toEqual({ group: "closed", basis: "maintainer", counted_reviews: 1 });
  });
});

describe("null-result support", () => {
  it("distinguishes policy acceptance on merge from counted support, incomplete work and supersession", () => {
    const repo = emptyRepo();
    const context = ctx();
    expect(deriveNodeStatus(entry(), [], context)).toBe("accepted");
    expect(graveyardEvidenceForRepo(repo, context)(entry())).toMatchObject({ group: "reported", basis: "merge", counted_reviews: 0 });
    expect(graveyardEvidenceForRepo(repo)(entry(), "accepted")).toMatchObject({ group: "reported", basis: "none" });
    repo.reviews = [reviewRec(hold, 2, "valid"), reviewRec(hold, 3, "valid"), reviewRec(hold, 1, "invalid")];
    const evidence = graveyardEvidenceForRepo(repo, context);
    expect(evidence(entry())).toMatchObject({ group: "verified", basis: "reviews", counted_reviews: 2 });
    expect(evidence(entry({ reason_code: "blocked-tool" }))).toMatchObject({ group: "reported", reason_code: "blocked-tool" });
    expect(evidence(entry({ promoted_to_finding: finding }))).toMatchObject({ group: "superseded" });
    expect(evidence(entry(), "deprecated")).toMatchObject({ group: "superseded" });
  });

  it("respects counted challenges, a deciding designation, appeals and maintainer override", () => {
    const repo = emptyRepo({ reviews: [reviewRec(hold, 2, "invalid")] });
    expect(graveyardEvidenceForRepo(repo, ctx())(entry())).toMatchObject({ group: "disputed", counted_reviews: 1 });
    const context = ctx({}, { designation: () => ({
      object: hold, verdict: "valid", severity: null, duplicate_of: null, effect: "decides", confirmed: false, at: "2026-12-01",
    }) });
    expect(graveyardEvidenceForRepo(repo, context)(entry())).toMatchObject({
      group: "verified", basis: "designation", conflicting_verdicts: true,
    });
    repo.reviews.push(reviewRec(hold, 3, "invalid"));
    expect(graveyardEvidenceForRepo(repo, context)(entry())).toMatchObject({ group: "disputed", basis: "reviews" });
    repo.decisions.push(decisionRec(hold, { outcome: "accepted" }));
    expect(graveyardEvidenceForRepo(repo, context)(entry())).toMatchObject({ group: "verified", basis: "maintainer" });
  });
});

describe("optional claim receipts", () => {
  it("checks references against the writer's own pins and attachment directory", () => {
    const r = reviewRec(finding, 2, "valid", "medium", { baseline: "R0", pins, evidence_receipts: [receipt] });
    expect(validateRecord("review", r)).toEqual([]);
    const invalid = { ...receipt, pin_index: 1, evidence_path: "findings/FND-000002/evidence/check.txt" };
    r.data.evidence_receipts = [invalid];
    expect(validateRecord("review", r).map((i) => i.rule)).toEqual(["receipt.pin-index", "receipt.path"]);
    r.data.evidence_receipts = [{ ...receipt, evidence_path: "findings/FND-000001/evidence/../finding.md" }];
    expect(validateRecord("review", r).map((i) => i.rule)).toContain("receipt.path");
    r.data.evidence_receipts = Array.from({ length: 9 }, () => receipt);
    expect(validateRecord("review", r).some((i) => i.level === "error")).toBe(true);
  });

  it("checks file existence after streaming as well as during full validation", () => {
    const path = "findings/FND-000001/evidence/check.txt";
    const b = bundle(findingData(finding, { pins, evidence_receipts: [{ ...receipt, evidence_path: path }] }));
    const repo = emptyRepo({ findings: [b] });
    const missing = (opts = {}) => validateContent(repo, policy, opts).filter((i) => i.rule === "receipt.missing-file");
    expect(missing()).toHaveLength(1);
    b.evidence.push(path);
    expect(missing()).toHaveLength(0);
    const stream = streamChecksWhileLoading([], policy);
    stream.onRecord(b.finding, "finding");
    b.evidence = [];
    expect(missing({ prechecked: stream.results, pinIssuesByPath: stream.pinIssuesByPath })).toHaveLength(1);
  });
});
