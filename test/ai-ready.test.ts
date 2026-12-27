import { describe, expect, it } from "vitest";
import { aiReadyRefusal, issueRefs, missingAiReady, reviewOnly } from "../src/ai-ready.js";

describe("the ai-ready gate checks the work, not the prose (#156)", () => {
  const issue = (over: Record<string, unknown> = {}) => ({ number: 1, state: "open", labels: ["ai-ready"], isPullRequest: false, ...over }) as any;

  it("reads only the Closes/Fixes lines", () => {
    expect(issueRefs("Implement what is missing, Closes #118; also tensor4all/tenferro-rs#42 as background")).toEqual([{ n: 118 }]);
    // a pass over the whole set was the bug: this line is the target
    expect(issueRefs("Fixes #2503")).toEqual([{ n: 2503 }]);
    expect(issueRefs("background only: #1 and owner/repo#2")).toEqual([]);
  });

  it("passes a brief whose target is ai-ready while context cites merged PRs and other issues", async () => {
    const gh = { issue: async (_r: string, n: number) => (n === 2503 ? issue({ labels: ["ai-ready"] }) : issue({ labels: ["xreview:done"] })) } as any;
    const brief = "Work on #2503, Closes #2503. Context: tensor4all/colmat-benchmark#280 (merged PR), owner/repo#1773 reviewed, #2434.";
    expect(await missingAiReady(gh, "shinaoka/koushi-matrix", brief)).toEqual([]);
  });

  it("still refuses an unlabeled target", async () => {
    const gh = { issue: async () => issue({ labels: ["bug"] }) } as any;
    const missing = await missingAiReady(gh, "tensor4all/tenferro-sci-rs", "Closes #118");
    expect(missing).toHaveLength(1);
    expect(aiReadyRefusal(missing)).toMatch(/refused:.*#118.*not ai-ready/s);
  });

  it("a cited merged PR or closed issue is not a target to decide about", async () => {
    // a Closes line that points at a merged PR or a closed issue is skipped, not refused
    const gh = { issue: async (_r: string, n: number) => (n === 280 ? issue({ isPullRequest: true, labels: [] }) : issue({ state: "closed", labels: [] })) } as any;
    expect(await missingAiReady(gh, "org/repo", "Closes #280")).toEqual([]);
    expect(await missingAiReady(gh, "org/repo", "Fixes #9")).toEqual([]);
    // an issue that cannot be read is skipped rather than refused
    expect(await missingAiReady({ issue: async () => undefined } as any, "org/repo", "Closes #9")).toEqual([]);
  });
});


describe("a review request is not gated by ai-ready (#176)", () => {
  it("reads the review briefs the leads actually write as read-only, and not as implementation", () => {
    expect(reviewOnly("Independent pi review of tensor4all/tenferro-benchmark #639 (issue #637 + #638 suite cases): read the diff, report verdict + blocking items to the job thread; do not post a verdict, do not merge, do not edit code.")).toBe(true);
    expect(reviewOnly("This is a review, not an implementation. Judge: ... Do not post the verdict (you cannot), do not merge, do not change code, do not run measurements.")).toBe(true);
    expect(reviewOnly("独立レビュー: APPROVE か blocking 付き CHANGES かを判定して job thread に報告。push・merge・verdict 投稿はしない。")).toBe(true);
    expect(reviewOnly("Read-only independent review of tensor4all/tenferro-benchmark#631 ... report a Verdict line in the job thread only — no gh, no push, no measurements.")).toBe(true);
    // the lead's brief is read too, not only the details file; these forms are from the real briefs
    expect(reviewOnly("Re-review koushi-matrix PR #2512 at head 6010ce1f; Verdict in plain 3-line text in the job thread, no GitHub writes.", { brief: "Re-review koushi-matrix PR #2512 at head 6010ce1f; Verdict in plain 3-line text in the job thread, no GitHub writes." })).toBe(true);
    expect(reviewOnly("review the diff", { brief: "Verdict on PR #2516 at its new head; Reports verdict + blocking count in the job thread; edits nothing." })).toBe(true);
    expect(reviewOnly("details without a marker", { brief: "Review PR #2523 at head a62610a2 and report the verdict to this job thread." })).toBe(true);
    // an implementation request is not a review, even when it cites a review
    expect(reviewOnly("Fix the 3 blocking findings of the independent review at head 7443de28 on PR #276; push within 15 min, do not merge.")).toBe(false);
    expect(reviewOnly("campaign-toolkit#166: reproduce the quiet-cell misjudgement, fix it, regression test, re-measure. push within 15 min, do not merge.")).toBe(false);
    expect(reviewOnly("Add the benchmark workflow + docs, one PR.", { kind: "issue", doneWhen: "issue_closed" })).toBe(false);
    // the kind and the condition still decide
    expect(reviewOnly("anything", { kind: "review" })).toBe(true);
    expect(reviewOnly("anything", { doneWhen: "review_passed" })).toBe(true);
  });
});

describe("the ai-ready gate reads the step's handle issue, not a Closes example in the text (#299)", () => {
  it("a Closes line in the details that is an example does not refuse an ai-ready step", async () => {
    const asked: number[] = [];
    const gh = { issue: async (_r: string, n: number) => { asked.push(n); return { number: n, state: "open", labels: ["ai-ready"], isPullRequest: false } as any; } } as any;
    // the real text: "a line `Closes #3433`-style: exactly `Closes #3429`", step handle issue 3429
    const text = "body has a line `Closes #3433`-style: exactly `Closes #3429`";
    expect(await missingAiReady(gh, "tensor4all/tenferro-rs", text, { repo: "tensor4all/tenferro-rs", n: 3429 })).toEqual([]);
    expect(asked).toEqual([3429]); // #3433 was never read
  });

  it("refuses the step's issue and names the other issue it did not check", async () => {
    const gh = { issue: async (_r: string, n: number) => ({ number: n, state: "open", labels: n === 3429 ? ["bug"] : ["ai-ready"], isPullRequest: false }) as any } as any;
    const missing = await missingAiReady(gh, "tensor4all/tenferro-rs", "Closes #3433-style: exactly Closes #3429", { repo: "tensor4all/tenferro-rs", n: 3429 });
    expect(missing).toHaveLength(1);
    expect(missing[0].n).toBe(3429);
    const refusal = aiReadyRefusal(missing);
    expect(refusal).toMatch(/#3429.*not ai-ready/);
    expect(refusal).toMatch(/also names tensor4all\/tenferro-rs#3433, which is not the step's issue/);
  });
});
