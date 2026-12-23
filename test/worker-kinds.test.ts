import { describe, expect, it } from "vitest";
import { kindFamily, modelFamily, modelFamilyOfHint } from "../src/worker-kinds.js";

describe("the model family is not the CLI family (#242)", () => {
  it("a GPT slot and a DeepSeek slot are different models, though both are pi", () => {
    expect(kindFamily("pi-mac")).toBe("pi");
    expect(kindFamily("pi-deepseek-mac")).toBe("pi");
    expect(modelFamily("pi-mac")).toBe("pi-gpt");
    expect(modelFamily("pi-evo")).toBe("pi-gpt");
    expect(modelFamily("pi-deepseek-mac")).toBe("pi-deepseek");
    expect(modelFamily("claude-opus-evo")).toBe("claude-opus");
    expect(modelFamily("claude-sonnet-evo")).toBe("claude-sonnet");
    expect(modelFamily("agy-evo")).toBe("agy");
  });
  it("a request's model hint names the family", () => {
    expect(modelFamilyOfHint("gpt")).toBe("pi-gpt");
    expect(modelFamilyOfHint("GPT-6.2")).toBe("pi-gpt");
    expect(modelFamilyOfHint("deepseek")).toBe("pi-deepseek");
    expect(modelFamilyOfHint("sonnet")).toBe("claude-sonnet");
    expect(modelFamilyOfHint("opus")).toBe("claude-opus");
    expect(modelFamilyOfHint("gemini")).toBe("agy");
    expect(modelFamilyOfHint(undefined)).toBeUndefined();
  });
});
