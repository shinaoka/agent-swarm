import { describe, expect, it } from "vitest";
import { crossProvider, formatProvenance, kindProvider, provenanceOf, providerFamily } from "../src/verdict-provenance.js";

describe("a verdict records who produced it (#238)", () => {
  it("formats and parses the program's line, with and without kind and job", () => {
    const line = formatProvenance({ worker: "evo-w2", kind: "agy-evo", cli: "agy", provider: "google", model: "Gemini Neon (High)", job: "$j1" });
    expect(line).toBe("Reviewed by: evo-w2 (agy-evo): agy/google/Gemini Neon (High) [job $j1]");
    expect(provenanceOf(`Verdict: APPROVE ${"a".repeat(40)}\nHead reviewed: ${"a".repeat(40)}\n\n${line}\n\nprose`)).toEqual({ worker: "evo-w2", kind: "agy-evo", cli: "agy", provider: "google", model: "Gemini Neon (High)", job: "$j1" });
    const bare = provenanceOf("Reviewed by: subagent:sub-1: pi/deepseek/deepseek-v4.1-flash");
    expect(bare).toMatchObject({ worker: "subagent:sub-1", cli: "pi", provider: "deepseek", model: "deepseek-v4.1-flash" });
    expect(provenanceOf("Verdict: APPROVE abc\n\ngpt-6.1-sol adversarial review")).toBeUndefined();
  });

  it("derives the provider family from the CLI and the model", () => {
    expect(providerFamily("agy", "Gemini Neon (High)")).toBe("google");
    expect(providerFamily("claude", "opus")).toBe("anthropic");
    expect(providerFamily("pi", "deepseek-v4.1-flash")).toBe("deepseek");
    expect(providerFamily("pi", "gpt-6.2-sol")).toBe("openai");
    expect(kindProvider("agy-evo")).toBe("google");
    expect(kindProvider("claude-sonnet-mac")).toBe("anthropic");
    expect(kindProvider("pi-deepseek-evo")).toBe("deepseek");
    expect(kindProvider(undefined)).toBeUndefined();
  });

  it("a verdict from the implementing provider does not satisfy a cross-provider review", () => {
    const agy = { worker: "evo-w1", cli: "agy", provider: "google", model: "Gemini Neon (High)" };
    expect(crossProvider(agy, { kind: "agy-evo" })).toMatchObject({ ok: false });
    expect(crossProvider(agy, { kind: "agy-evo" }).why).toMatch(/the same provider that implemented it \(google\)/);
    expect(crossProvider(agy, { kind: "claude-sonnet-evo" }).ok).toBe(true);
    // unknown implementation: the verdict stands as recorded, and the caller is told
    expect(crossProvider(agy, undefined)).toMatchObject({ ok: true });
    expect(crossProvider(agy, undefined).why).toMatch(/not recorded/);
  });
});
