import { describe, expect, it } from "vitest";
import { aiReadyRefusal, issueRefs, missingAiReady } from "../src/ai-ready.js";

describe("an implementation request on an issue that is not ai-ready (#151)", () => {
  it("reads the issue references out of a brief", () => {
    expect(issueRefs("Implement what is missing, Closes #118; also tensor4all/tenferro-rs#42")).toEqual([
      { n: 118 },
      { repo: "tensor4all/tenferro-rs", n: 42 },
    ]);
  });

  it("names the issue and its labels when the label is missing", async () => {
    const gh = { issue: async (r: string, n: number) => ({ number: n, labels: n === 118 ? ["bug"] : ["bug", "ai-ready"] }) } as any;
    const missing = await missingAiReady(gh, "tensor4all/tenferro-sci-rs", "Closes #118");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ repo: "tensor4all/tenferro-sci-rs", n: 118, labels: ["bug"] });
    expect(aiReadyRefusal(missing)).toMatch(/refused:.*tensor4all\/tenferro-sci-rs#118.*not ai-ready/s);
    // a labelled issue passes
    expect(await missingAiReady(gh, "tensor4all/tenferro-rs", "Closes #42")).toHaveLength(0);
    // an unreadable number (a PR, a missing issue) is not a refusal
    expect(await missingAiReady({ issue: async () => undefined } as any, "tensor4all/tenferro-rs", "Closes #9")).toHaveLength(0);
  });
});
