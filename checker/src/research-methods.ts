// Fixed, versioned prompts for the trusted part of an assignment. No paths, tools or contributor text.
// Use the existing record for the answer. These prompts never grant permissions or change the review rules.
const methods = {
  "prior-work": [
    "Compare prior work",
    "Which assumption or boundary changes relative to a cited result on the same target?",
    "Prior result · shared scope · one changed condition · observation · remaining limit",
  ],
  "specification": [
    "Read the specification",
    "Which exact words imply the claim? Check whether a second reading gives the same observable result.",
    "Source span · requirement · competing reading · distinguishing example · remaining ambiguity",
  ],
  "proof-scope": [
    "Match proof assumptions",
    "Which premise connects each formal statement to the claimed behaviour? Separate statement review from prover execution.",
    "Statement and revision · premise · matching construction · unchecked obligation · verification actually performed",
  ],
  "revision-comparison": [
    "Compare revisions",
    "What changed between the two named revisions under the same assumptions?",
    "Old source · new source · fixed condition · observation on each side · limits of comparison",
  ],
  "controls": [
    "Check the evidence",
    "Does the observation persist with a matched control? Identify any step you could only inspect.",
    "Pinned input · expected result · observation · control and its result · omitted checks",
  ],
  "claim-scope": [
    "Bound the claim",
    "What is the weakest assumption needed for the claim, and where does the evidence stop?",
    "Claim · necessary premise · disconfirming observation sought · supported scope · unresolved boundary",
  ],
  "independent-review": [
    "Assess independently",
    "Form a provisional reading from the subject and its sources. Then compare other evidence and account for required context.",
    "Initial reading · observation · conflicting evidence · revision of view · narrowest supported conclusion",
  ],
  "synthesis": [
    "Reconcile the record",
    "Which inputs agree on the same revision and scope? Keep contrary results and superseded inputs visible.",
    "Current inputs · common conditions · disagreement · unresolved question · next distinct check",
  ],
  "source-check": [
    "Check a source",
    "Where does the primary text support the proposed interpretation? Separate quotations, inference and open questions.",
    "Pinned source · precise location · supported assertion · inference · missing support",
  ],
  "plain-language": [
    "Explain the result",
    "Could a reader recover the claim and its limits using the source's own terms?",
    "Source words · observed difference · practical consequence · correction · terms introduced",
  ],
} as const;

export type ResearchMethodId = keyof typeof methods;
export function researchMethod(kind: string, targets: readonly string[]) {
  const proof = targets.some((id) => id.startsWith("PRF-"));
  let id: ResearchMethodId;
  switch (kind) {
    case "proof-new": case "proof-recheck": case "statement-check": id = "proof-scope"; break;
    case "baseline-update": id = "revision-comparison"; break;
    case "reproduce": case "crosstest-adapter": case "crosstest-vectors": id = "controls"; break;
    case "refute-attempt": id = "claim-scope"; break;
    case "finding-review": case "object-review": id = "independent-review"; break;
    case "graph-curation": id = "synthesis"; break;
    case "model-section": id = "specification"; break;
    case "lead-research": case "area-review":
      id = proof ? "proof-scope" : targets.some((t) => t.startsWith("SPC-")) ? "specification" : "prior-work";
      break;
    case "triage": id = "source-check"; break;
    case "explainer-module": case "unsolicited-finding": id = "plain-language"; break;
    default: return undefined;
  }
  const [title, question, format] = methods[id];
  return { id, version: 1 as const, title, question, format, optional: true as const };
}
