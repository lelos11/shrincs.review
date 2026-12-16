// Text helpers used by every page (site/src/lib/format.ts): plurals and UTC timestamps (UX audit items 5 and 7).
import { describe, expect, it } from "vitest";
import { lineParts, noun, num, plural, utc } from "../src/lib/format.ts";

describe("plural", () => {
  it("uses the singular for exactly one", () => {
    expect(plural(1, "active lease")).toBe("1 active lease");
  });
  it("adds s for any other count, zero included", () => {
    expect(plural(2, "active lease")).toBe("2 active leases");
    expect(plural(0, "active lease")).toBe("0 active leases");
    expect(plural(771, "free task slot")).toBe("771 free task slots");
  });
  it("prints counts of a thousand or more with separators, as the homepage does", () => {
    expect(plural(1600, "finding")).toBe("1,600 findings");
    expect(plural(66178, "slot")).toBe("66,178 slots");
    expect(num(23649)).toBe("23,649");
  });
  it("takes an irregular plural", () => {
    expect(plural(1, "entry", "entries")).toBe("1 entry");
    expect(plural(3, "entry", "entries")).toBe("3 entries");
    expect(plural(2, "person", "people")).toBe("2 people");
  });
});

describe("noun", () => {
  it("gives the noun alone, for a count printed apart from it", () => {
    expect(noun(1, "Active lease")).toBe("Active lease");
    expect(noun(0, "Active lease")).toBe("Active leases");
    expect(noun(2, "Finding under review", "Findings under review")).toBe("Findings under review");
  });
});

describe("utc", () => {
  it("drops seconds and milliseconds from the text and keeps a clean machine value", () => {
    expect(utc("2026-12-11T04:57:27.981Z")).toEqual({ iso: "2026-12-11T04:57:27Z", text: "2026-12-11 04:57 UTC" });
    expect(utc("2026-12-11T04:10:00Z")).toEqual({ iso: "2026-12-11T04:10:00Z", text: "2026-12-11 04:10 UTC" });
  });
  it("converts an offset to UTC", () => {
    expect(utc("2026-12-11T01:30:00+02:00").text).toBe("2026-12-10 23:30 UTC");
  });
  it("keeps a date-only value as a date", () => {
    expect(utc("2026-12-11")).toEqual({ iso: "2026-12-11", text: "2026-12-11" });
  });
  it("accepts a Date and an epoch number", () => {
    expect(utc(new Date(Date.UTC(2026, 0, 2, 3, 4, 5))).text).toBe("2026-01-02 03:04 UTC");
    expect(utc(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).toEqual({ iso: "2026-12-31T23:59:59Z", text: "2026-12-31 23:59 UTC" });
  });
  it("returns a value that is not a date unchanged, never 'Invalid Date'", () => {
    expect(utc("not stated")).toEqual({ iso: "not stated", text: "not stated" });
  });
  it("never shows milliseconds or the raw T separator", () => {
    for (const v of ["2026-12-11T04:57:27.981Z", "2026-06-01T00:00:00.000Z"]) expect(utc(v).text).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  });
});

describe("lineParts", () => {
  it("cuts a copy line after the :// of an address and after each later slash, and the parts join back exactly", () => {
    const line = "Get https://shrincs.review/results.txt and help me read the results of the SHRINCS review.";
    expect(lineParts(line)).toEqual(["Get https://", "shrincs.review/", "results.txt and help me read the results of the SHRINCS review."]);
    expect(lineParts(line).join("")).toBe(line);
  });
  it("leaves a line with no address whole", () => {
    expect(lineParts("no address here")).toEqual(["no address here"]);
  });
});
