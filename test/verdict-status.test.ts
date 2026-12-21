import { describe, expect, it } from "vitest";
import { ensureVerdictStatus, refreshAlreadySent, verdictStatusMismatch } from "../src/verdict-status.js";

const HEAD = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";
const verdict = { author: "agent-swarm-shinaoka[bot]", body: `Verdict: APPROVE ${HEAD}\nHead reviewed: ${HEAD}`, at: "2026-12-21T22:03:47Z" };
const status = (state: string) => [{ name: "verdict at head", state, bucket: state === "SUCCESS" ? "pass" : state === "FAILURE" ? "fail" : "pending" }];

describe("an APPROVE verdict and the repository's verdict at head status (#223)", () => {
  it("is a mismatch when the status is failure or missing, and nothing when it is success", () => {
    expect(verdictStatusMismatch({ head: HEAD, comments: [verdict], statuses: status("FAILURE") })).toMatchObject({ state: "failure", by: verdict.author });
    expect(verdictStatusMismatch({ head: HEAD, comments: [verdict], statuses: status("SUCCESS") })).toBeUndefined();
    expect(verdictStatusMismatch({ head: HEAD, comments: [verdict], statuses: [] })).toMatchObject({ state: "missing" });
    // a REJECT verdict is not the mismatch (its status is meant to be red)
    const reject = { ...verdict, body: `Verdict: REJECT ${HEAD}\nHead reviewed: ${HEAD}` };
    expect(verdictStatusMismatch({ head: HEAD, comments: [reject], statuses: status("FAILURE") })).toBeUndefined();
  });

  it("refreshes once and reports still-failing; a success after the refresh is not reported", async () => {
    let state = "FAILURE";
    const comments = [verdict];
    const gh = {
      issueComments: async () => [...comments],
      commitStatuses: async () => status(state),
      pr: async () => ({ reviews: [] }),
      comment: async (_r: string, _n: number, b: string) => { comments.push({ author: verdict.author, body: b, at: "2026-12-21T22:04:00Z" }); state = "SUCCESS"; },
    };
    const ok = await ensureVerdictStatus({ gh, repo: "org/repo", pr: 3305, head: HEAD, pollMs: 0, graceAttempts: 1, attempts: 2, wait: async () => {} });
    expect(ok).toMatchObject({ refreshed: true, still: false, state: "success" });
    expect(comments.map((c) => c.body)).toContain("/xreview-refresh");
    expect(refreshAlreadySent(comments, verdict.at)).toBe(true);

    // the status stays red: the retry is not repeated, and still is true
    state = "FAILURE";
    const comments2 = [verdict];
    const gh2 = {
      issueComments: async () => [...comments2],
      commitStatuses: async () => status("FAILURE"),
      pr: async () => ({ reviews: [] }),
      comment: async (_r: string, _n: number, b: string) => { comments2.push({ author: verdict.author, body: b, at: "2026-12-21T22:04:00Z" }); },
    };
    const bad = await ensureVerdictStatus({ gh: gh2, repo: "org/repo", pr: 3305, head: HEAD, pollMs: 0, graceAttempts: 1, attempts: 2, wait: async () => {} });
    expect(bad).toMatchObject({ refreshed: true, still: true, state: "failure" });
    expect(comments2.filter((c) => c.body === "/xreview-refresh").length).toBe(1);
    // a second check sees the refresh already sent and does not post another
    const again = await ensureVerdictStatus({ gh: gh2, repo: "org/repo", pr: 3305, head: HEAD, pollMs: 0, graceAttempts: 1, attempts: 1, wait: async () => {} });
    expect(again).toMatchObject({ refreshed: false, still: true });
  });

  it("does nothing when the status is already success", async () => {
    let posted = 0;
    const gh = {
      issueComments: async () => [verdict],
      commitStatuses: async () => status("SUCCESS"),
      pr: async () => ({ reviews: [] }),
      comment: async () => { posted++; },
    };
    const ok = await ensureVerdictStatus({ gh, repo: "org/repo", pr: 3305, head: HEAD, wait: async () => {} });
    expect(ok).toMatchObject({ refreshed: false, still: false, state: "success" });
    expect(posted).toBe(0);
  });
});
