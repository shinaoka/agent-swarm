import { describe, expect, it } from "vitest";
import { canonicalProvider, reviewClassOf, reviewProviders, type ReviewRule } from "../src/review-rule.js";

const RULE: ReviewRule = {
  authorProviderMayReview: false,
  defaultProviders: ["openai"],
  fallbackWhenAuthorIsDefault: ["anthropic", "google"],
  classes: [{ name: "low-risk", providers: ["openai", "google", "anthropic"], paths: ["docs/**", "**/*.md", "**/tests/**", ".github/workflows/**"], exclude: ["**/release*.yml"] }],
};

describe("the review class comes from the changed files (#252)", () => {
  it("documents are low-risk, one source file is not", () => {
    expect(reviewClassOf(RULE, "o/r", ["README.md", "docs/a.md"])?.name).toBe("low-risk");
    expect(reviewClassOf(RULE, "o/r", ["src/linalg.rs"])).toBeUndefined();
    expect(reviewClassOf(RULE, "o/r", ["README.md", "src/linalg.rs"])).toBeUndefined();
    expect(reviewClassOf(RULE, "o/r", [".github/workflows/release.yml"])).toBeUndefined();
  });

  it("the author's provider may not review; the fallback applies when it is the allowed one", () => {
    const docs = reviewProviders(RULE, { repo: "o/r", files: ["README.md"], authorProviders: ["google"] });
    expect(docs.providers).toEqual(["openai", "anthropic"]);
    // source written by GPT: Claude and Gemini may approve it (owner, 2026-12-25)
    const source = reviewProviders(RULE, { repo: "o/r", files: ["src/x.rs"], authorProviders: ["openai"] });
    expect(source.providers).toEqual(["anthropic", "google"]);
    expect(source.providers).not.toContain("openai");
    // source written by Claude: only GPT may approve it (the fallback is the default provider's own)
    expect(reviewProviders(RULE, { repo: "o/r", files: ["src/x.rs"], authorProviders: ["anthropic"] }).providers).toEqual(["openai"]);
    // two authors from two providers: nothing left, the owner decides
    expect(reviewProviders(RULE, { repo: "o/r", files: ["src/x.rs"], authorProviders: ["openai", "anthropic"] }).providers).toEqual([]);
    // a person's PR: no worker record, the default rule applies
    expect(reviewProviders(RULE, { repo: "o/r", files: ["src/x.rs"], authorProviders: [] }).providers).toEqual(["openai"]);
    // two authors from two providers: neither may review
    expect(reviewProviders(RULE, { repo: "o/r", files: ["README.md"], authorProviders: ["openai", "google"] }).providers).toEqual(["anthropic"]);
  });
});

describe("provider names are one vocabulary (#273)", () => {
  it("openai-codex is openai, and a rule naming openai can be met by a pi worker", () => {
    const rule: ReviewRule = { authorProviderMayReview: false, defaultProviders: ["openai"], fallbackWhenAuthorIsDefault: ["anthropic", "google"], classes: [] };
    // the GPT wrapper records openai-codex; the reviewer is compared as openai
    const d = reviewProviders(rule, { repo: "o/r", files: ["src/x.rs"], authorProviders: ["anthropic"] });
    expect(d.providers).toEqual(["openai"]);
    expect(canonicalProvider("openai-codex")).toBe("openai");
    expect(canonicalProvider("openai")).toBe("openai");
    expect(canonicalProvider("google")).toBe("google");
    expect(canonicalProvider("gemini")).toBe("google");
    expect(canonicalProvider("claude")).toBe("anthropic");
    expect(canonicalProvider("deepseek")).toBe("deepseek");
  });
});
