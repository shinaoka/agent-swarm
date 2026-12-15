import { describe, expect, it } from "vitest";
import { aiReadyRefusal, issueRefs, missingAiReady } from "../src/ai-ready.js";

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
