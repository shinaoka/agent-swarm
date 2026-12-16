import { describe, expect, it } from "vitest";
import { verdictAtHead, verdictCheck, verdictHead, verdictKind } from "../src/verdicts.js";

const HEAD = "49ab34afea12bcdef0123456789abcdef01234567";

describe("what counts as a verdict (#72)", () => {
  it("needs both lines, and the head they name must be the head asked about", () => {
    expect(verdictAtHead(HEAD, { comments: [{ author: "lead", body: "waiting for the approve at 49ab34af, blocking items pending" }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { comments: [{ author: "reviewer", body: `Verdict: APPROVE\nBlocking: 0` }] })).toBeUndefined(); // no head line
    expect(verdictAtHead(HEAD, { comments: [{ author: "reviewer", body: `Verdict: APPROVE\nHead reviewed: 0123456789abcdef` }] })).toBeUndefined(); // another head
    expect(verdictAtHead(HEAD, { comments: [{ author: "reviewer", body: `Verdict: APPROVE\nBlocking: 0\nHead reviewed: ${HEAD}` }] })).toMatchObject({ kind: "approve", by: "reviewer", source: "comment" });
  });

  it("reads a review by its commit and a recorded verdict by its head", () => {
    expect(verdictAtHead(HEAD, { reviews: [{ author: "rev", commit: HEAD, state: "APPROVED" }] })).toMatchObject({ kind: "approve", source: "review" });
    expect(verdictAtHead(HEAD, { reviews: [{ author: "rev", commit: "0123456", state: "APPROVED" }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { recorded: [{ head: HEAD, by: "worker:x", verdict: "approve" }] })).toMatchObject({ source: "ledger" });
    expect(verdictKind("## Verdict: CHANGES_REQUESTED\nHead reviewed: x")).toBe("changes_requested");
  });
});

describe("the formats the shared workflow and the reviewers write (#81)", () => {
  const HEAD = "8e317f7f00000000000000000000000000000000";
  it("reads Reviewed head, Head reviewed and Head", () => {
    for (const label of ["Head reviewed:", "Reviewed head:", "Head:"]) {
      expect(verdictAtHead(HEAD, { comments: [{ author: "rev", body: `VERDICT: APPROVE\n${label} ${HEAD}` }] })).toMatchObject({ kind: "approve" });
    }
  });

  it("the shared xreview-labels.yml fixtures and verdicts.ts agree", () => {
    // the two bodies the workflow counts (VERDICT: APPROVE + a head mention) must both be verdicts here too
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: "VERDICT: APPROVE\n\nReviewed head: 8e317f7f" }] })).toMatchObject({ kind: "approve" });
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: "Verdict: APPROVE\nHead reviewed: 8e317f7f" }] })).toMatchObject({ kind: "approve" });
    // a status report still is not one
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: "waiting for the approve at 8e317f7f" }] })).toBeUndefined();
  });

  it("a passing verdict-at-head check is reported as such", () => {
    expect(verdictCheck([{ name: "verdict at head", bucket: "pass" }])).toEqual({ state: "pass" });
    expect(verdictCheck([{ name: "verdict at head", bucket: "fail" }])).toEqual({ state: "fail" });
    expect(verdictCheck([{ name: "other", bucket: "pass" }])).toBeUndefined();
  });
});

describe("a verdict that names the head on its own line (#117)", () => {
  it("is read, which is the form the reviewers actually post", () => {
    const body = "Verdict: APPROVE 25082cae66536c0d085eb6d2bbfb535e371a2103\n\nNothing to add.";
    expect(verdictKind(body)).toBe("approve");
    expect(verdictHead(body)).toBe("25082cae66536c0d085eb6d2bbfb535e371a2103");
    // the separate-line form keeps working
    expect(verdictHead("Verdict: REJECT\nHead reviewed: 905c32f7abc")).toBe("905c32f7abc");
  });
});

describe("a carried verdict names the head it carries from (#172)", () => {
  it("reads Carried from / Carry rule / Diff checked by out of a verdict comment", () => {
    const body = `Verdict: APPROVE\nHead reviewed: ${HEAD}\nCarried from: 0123456789abcdef\nCarry rule: merge-of-main`;
    const v = verdictAtHead(HEAD, { comments: [{ author: "lead", body }] });
    expect(v).toMatchObject({ kind: "approve", carry: { from: "0123456789abcdef", rule: "merge-of-main" } });
    expect(verdictAtHead(HEAD, { comments: [{ author: "lead", body: `Verdict: APPROVE\nHead reviewed: ${HEAD}\nCarried from: 0123456789abcdef\nCarry rule: 3\nDiff checked by: lead-a` }] })?.carry).toEqual({ from: "0123456789abcdef", rule: "diff-checked", checkedBy: "lead-a" });
    // a normal verdict carries nothing
    expect(verdictAtHead(HEAD, { comments: [{ author: "rev", body: `Verdict: APPROVE\nHead reviewed: ${HEAD}` }] })?.carry).toBeUndefined();
    // both markers are needed: a Carried from line alone is not a carry
    expect(verdictAtHead(HEAD, { comments: [{ author: "lead", body: `Verdict: APPROVE\nHead reviewed: ${HEAD}\nCarried from: 0123456789abcdef` }] })?.carry).toBeUndefined();
  });
});
