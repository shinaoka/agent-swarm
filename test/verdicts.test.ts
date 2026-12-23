import { describe, expect, it } from "vitest";
import { gateVerdictBody, verdictAtHead, verdictAuthors, verdictCheck, verdictGateHead, verdictHead, verdictKind } from "../src/verdicts.js";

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


describe("a verdict must come from the swarm's own posting path (#189)", () => {
  const HEAD = "27cf06df00000000000000000000000000000000";
  const approve = `Verdict: APPROVE\nBlocking items: 0\nHead reviewed: ${HEAD}`;
  it("with [github] bot configured only the App's comments and reviews count; a recorded verdict does", () => {
    const trusted = verdictAuthors({ bot: "agent-swarm-shinaoka" });
    expect(trusted).toEqual(["agent-swarm-shinaoka", "agent-swarm-shinaoka[bot]"]);
    // the owner's personal account is exactly the token a worker could reach: its APPROVE is not a verdict
    expect(verdictAtHead(HEAD, { comments: [{ author: "shinaoka", body: approve }], trusted })).toBeUndefined();
    expect(verdictAtHead(HEAD, { comments: [{ author: "agent-swarm-shinaoka[bot]", body: approve }], trusted })).toMatchObject({ kind: "approve", source: "comment" });
    expect(verdictAtHead(HEAD, { comments: [{ author: "agent-swarm-shinaoka", body: approve }], trusted })).toMatchObject({ kind: "approve" });
    expect(verdictAtHead(HEAD, { reviews: [{ author: "shinaoka", commit: HEAD, state: "APPROVED" }], trusted })).toBeUndefined();
    expect(verdictAtHead(HEAD, { reviews: [{ author: "agent-swarm-shinaoka[bot]", commit: HEAD, state: "APPROVED" }], trusted })).toMatchObject({ kind: "approve", source: "review" });
    expect(verdictAtHead(HEAD, { recorded: [{ head: HEAD, by: "subagent:reviewer", verdict: "approve" }], trusted })).toMatchObject({ source: "ledger" });
    // no bot configured: the project cannot verify, and the old behaviour (any author) stands
    expect(verdictAuthors({})).toBeUndefined();
    expect(verdictAtHead(HEAD, { comments: [{ author: "shinaoka", body: approve }] })).toMatchObject({ kind: "approve" });
  });
  it("verdict_authors extends the list (an App-less repository), and the slug is case-insensitive", () => {
    expect(verdictAuthors({ bot: "Agent-Swarm-Shinaoka", verdictAuthors: ["Shinaoka"] })).toEqual(["shinaoka", "agent-swarm-shinaoka", "agent-swarm-shinaoka[bot]"]);
  });
});


describe("a provisional verdict is never the head's verdict (#198)", () => {
  const HEAD = "c8ba642100000000000000000000000000000000";
  const provisional = `**Verdict: CHANGES_REQUESTED (provisional — review truncated)**\nHead reviewed: ${HEAD}`;
  const full = `Verdict: CHANGES_REQUESTED\nHead reviewed: ${HEAD}`;
  it("skips provisional comments and reviews; the full verdict at the same head counts", () => {
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: provisional }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { reviews: [{ author: "a", commit: HEAD, state: "CHANGES_REQUESTED", body: provisional }] })).toBeUndefined();
    expect(verdictAtHead(HEAD, { comments: [{ author: "a", body: provisional }, { author: "a", body: full }] })).toMatchObject({ kind: "changes_requested" });
  });
});


describe("the Verdict line is written in the repository gate's form (#212)", () => {
  const HEAD = "eebe5ae3b791e09ba936a83499da370e91fabd2c";
  it("does not read a head written as 'at head <sha>', and exposes the gate-format head", () => {
    expect(verdictHead(`Verdict: APPROVE at head ${HEAD}`)).toBeUndefined();
    expect(verdictHead(`Verdict: APPROVE at ${HEAD}`)).toBe(HEAD);
    expect(verdictHead(`Verdict: APPROVE ${HEAD}`)).toBe(HEAD);
    expect(verdictGateHead(`Verdict: APPROVE at ${HEAD}`)).toBe(HEAD);
    expect(verdictGateHead(`Verdict: APPROVE ${HEAD}`)).toBe(HEAD);
    expect(verdictGateHead(`Verdict: APPROVE at head ${HEAD}`)).toBeUndefined();
    expect(verdictGateHead(`Verdict: APPROVE ${HEAD.slice(0, 12)}`)).toBeUndefined();
    expect(verdictGateHead(`**Verdict: APPROVE** at ${HEAD}`)).toBe(HEAD);
    expect(verdictGateHead(`Verdict: APPROVE ${HEAD} and ${HEAD}`)).toBeUndefined();
  });
  it("normalizes a review body to 'Verdict: KIND <head>', keeps a provisional verdict, and refuses conflicts", () => {
    const body = `Verdict: APPROVE at head ${HEAD}\nHead reviewed: ${HEAD}\n\nnotes`;
    const g = gateVerdictBody(body, HEAD);
    expect(g.ok).toBe(true);
    if (g.ok) {
      expect(g.body).toContain(`Verdict: APPROVE ${HEAD}`);
      expect(g.body).not.toContain("at head");
      expect(g.body).toContain("notes");
      expect(g.body).toContain(`Head reviewed: ${HEAD}`);
    }
    const noHead = gateVerdictBody("Verdict: APPROVE\nBlocking: 0", HEAD);
    expect(noHead.ok && noHead.body).toContain(`Verdict: APPROVE ${HEAD}`);
    expect(noHead.ok && noHead.body).toContain(`Head reviewed: ${HEAD}`);
    const prov = `**Verdict: CHANGES_REQUESTED (provisional — review truncated)**\nHead reviewed: ${HEAD}`;
    const gp = gateVerdictBody(prov, HEAD);
    expect(gp.ok && gp.body).toBe(prov);
    expect(gateVerdictBody(`Verdict: APPROVE\nHead reviewed: ${"f".repeat(40)}`, HEAD).ok).toBe(false);
    expect(gateVerdictBody(`Verdict: APPROVE ${HEAD}\nVerdict: CHANGES_REQUESTED ${HEAD}`, HEAD).ok).toBe(false);
  });
});

describe("the newest verdict at a head decides (#245)", () => {
  const HEAD = "e".repeat(40);
  const comment = (kind: string, at: string, body = "") => ({ author: "agent-swarm-shinaoka[bot]", at, body: `Verdict: ${kind} ${HEAD}\nHead reviewed: ${HEAD}${body ? `\n\n${body}` : ""}` });

  it("a later APPROVE at the same head supersedes an earlier CHANGES_REQUESTED from the same account", () => {
    const at = verdictAtHead(HEAD, { comments: [comment("CHANGES_REQUESTED", "2026-12-23T01:00:00Z"), comment("APPROVE", "2026-12-23T02:00:00Z")] });
    expect(at).toMatchObject({ kind: "approve" });
  });

  it("a later CHANGES_REQUESTED supersedes an earlier APPROVE", () => {
    const at = verdictAtHead(HEAD, { comments: [comment("APPROVE", "2026-12-23T01:00:00Z"), comment("CHANGES_REQUESTED", "2026-12-23T02:00:00Z")] });
    expect(at).toMatchObject({ kind: "changes_requested" });
  });

  it("without timestamps the last comment in order wins (GitHub returns oldest first)", () => {
    const bare = (kind: string) => ({ author: "agent-swarm-shinaoka[bot]", body: `Verdict: ${kind} ${HEAD}\nHead reviewed: ${HEAD}` });
    expect(verdictAtHead(HEAD, { comments: [bare("CHANGES_REQUESTED"), bare("APPROVE")] })).toMatchObject({ kind: "approve" });
  });
});
