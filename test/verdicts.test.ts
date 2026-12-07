import { describe, expect, it } from "vitest";
import { verdictAtHead, verdictKind } from "../src/verdicts.js";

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
