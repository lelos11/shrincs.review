import { describe, expect, it } from "vitest";
import { researchMethod } from "../src/research-methods.ts";

describe("research method selection", () => {
  it("uses fixed prompts only, with proof context taking precedence over general scope", () => {
    expect(researchMethod("area-review", ["PRF-000001", "SPC-hash"])).toMatchObject({ id: "proof-scope", version: 1, optional: true });
    expect(researchMethod("area-review", ["SPC-hash"])).toMatchObject({ id: "specification" });
    expect(researchMethod("area-review", [])).toMatchObject({ id: "prior-work" });
    expect(researchMethod("finding-review", ["PRF-000001"])).toMatchObject({ id: "independent-review" });
    expect(JSON.stringify(researchMethod("lead-research", ["some contributor data"]))).not.toContain("some contributor data");
    expect(researchMethod("unrecognized", [])).toBeUndefined();
  });
});
