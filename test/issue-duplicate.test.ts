import { describe, expect, it } from "vitest";
import { findDuplicateOpenIssue, issueRefs, titleTerms } from "../src/issue-duplicate.js";

describe("a near-duplicate of an open issue (#213)", () => {
  const x = {
    number: 128,
    title: "Ship a fitted Auto route row (FITTED_ROWS) and publish the >10% regret list",
    body: "Follow-up to #80 and #126 (the Auto route-selection machinery landed there; `FITTED_ROWS` is deliberately empty).",
  };

  it("finds the follow-up with the same parent and overlapping title terms", () => {
    const dup = findDuplicateOpenIssue({ title: "Follow-up to #80: fill FITTED_ROWS and list regimes with >10% regret in the cost model", body: "Follow-up to #80 (cost-model calibration)." }, [x]);
    expect(dup?.issue.number).toBe(128);
    expect(dup?.why).toMatch(/same parent #80/);
    expect(dup?.why).toMatch(/fitted_rows/);
    expect(dup?.why).toMatch(/regret/);
  });

  it("does not refuse a different issue, nor one that shares only the parent or only the words", () => {
    expect(findDuplicateOpenIssue({ title: "Fix the macOS build of the profiler", body: "unrelated" }, [x])).toBeUndefined();
    expect(findDuplicateOpenIssue({ title: "Follow-up to #80: document the profiler flags", body: "Follow-up to #80." }, [x])).toBeUndefined();
    expect(findDuplicateOpenIssue({ title: "Ship a fitted Auto route row and list the regret", body: "no parent reference" }, [x])).toBeUndefined();
  });

  it("refuses an issue that names the open one and shares a title term", () => {
    const dup = findDuplicateOpenIssue({ title: "FITTED_ROWS cleanup", body: "Follow-up to #128." }, [x]);
    expect(dup?.issue.number).toBe(128);
    expect(dup?.why).toMatch(/names #128/);
  });

  it("extracts parent references and meaningful title terms", () => {
    expect([...issueRefs("Follow-up to #80 and #126, refs #7")].sort((a, b) => a - b)).toEqual([7, 80, 126]);
    const t = titleTerms("Follow-up to #80: fill FITTED_ROWS and the >10% regret list");
    expect(t.has("fitted_rows")).toBe(true);
    expect(t.has("follow")).toBe(false);
    expect(t.has("80")).toBe(false);
  });
});
