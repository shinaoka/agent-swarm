import { describe, expect, it } from "vitest";
import { parseProject } from "../src/config.js";
import { buildCustomModel, customApiKey, resolveModel } from "../src/model.js";

const base = `name = "d"
[matrix]
account_id = "A"
owner = "@o:x"
owner_room = "!r:x"
`;
const custom = (extra = "", api = `api = "openai-completions"`) => `${base}
[models]
superagent = "ollama-cloud/glm-5.3-flash"
[models.custom]
provider = "ollama-cloud"
model = "glm-5.3-flash"
${api}
base_url = "https://ollama.com/v1"
api_key_env = "OLLAMA_API_KEY"
context_window = 1048576
max_tokens = 524288
reasoning = true
${extra}
[models.custom.cost]
input = 0.15
output = 0.5
cache_read = 0.03
cache_write = 0
`;
const env = { OLLAMA_API_KEY: "k-123" } as NodeJS.ProcessEnv;

describe("[models.custom]", () => {
  it("parses into the expected values, defaulting input to text", () => {
    expect(parseProject(custom()).custom).toEqual({
      provider: "ollama-cloud", model: "glm-5.3-flash", api: "openai-completions", baseUrl: "https://ollama.com/v1",
      apiKeyEnv: "OLLAMA_API_KEY", contextWindow: 1048576, maxTokens: 524288, reasoning: true, input: ["text"],
      cost: { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
    });
  });
  it("makes the custom model the superagent when models.superagent is absent", () => {
    expect(parseProject(custom().replace(/\[models\]\nsuperagent.*\n/, "[models]\n")).model).toBe("ollama-cloud/glm-5.3-flash");
  });
  it("names the missing field", () => {
    expect(() => parseProject(custom("", ""))).toThrow("missing models.custom.api");
    expect(() => parseProject(custom().replace(/base_url.*\n/, ""))).toThrow("missing models.custom.base_url");
    expect(() => parseProject(custom().replace(/api_key_env.*\n/, ""))).toThrow("missing models.custom.api_key_env");
    expect(() => parseProject(custom().replace(/context_window.*\n/, ""))).toThrow("models.custom.context_window");
  });
  it("resolves to a Model for a provider pi-ai does not know", () => {
    const c = parseProject(custom()).custom!;
    const m = resolveModel("ollama-cloud/glm-5.3-flash", c, env);
    expect([m.provider, m.id, m.api, m.baseUrl, m.contextWindow, m.maxTokens, m.reasoning, m.input])
      .toEqual(["ollama-cloud", "glm-5.3-flash", "openai-completions", "https://ollama.com/v1", 1048576, 524288, true, ["text"]]);
    expect(m.cost).toEqual({ input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 });
    expect(customApiKey(m, env)).toBe("k-123");
  });
  it("lets a custom model reuse a provider pi-ai knows, overriding the registry entry", () => {
    const c = { ...parseProject(custom()).custom!, provider: "anthropic", model: "claude-sonnet-4-5", api: "anthropic-messages", baseUrl: "https://proxy.example/v1" };
    const m = resolveModel("anthropic/claude-sonnet-4-5", c, env);
    expect([m.provider, m.id, m.api, m.baseUrl, m.contextWindow]).toEqual(["anthropic", "claude-sonnet-4-5", "anthropic-messages", "https://proxy.example/v1", 1048576]);
    // other anthropic models still come from pi-ai
    expect(resolveModel("anthropic/claude-opus-4-5", c, env).baseUrl).not.toBe("https://proxy.example/v1");
  });
  it("rejects an api that is not a registered transport", () => {
    const c = parseProject(custom("", `api = "carrier-pigeon"`)).custom!;
    expect(() => resolveModel("ollama-cloud/glm-5.3-flash", c, env)).toThrow(/models\.custom\.api "carrier-pigeon" is not a registered pi-ai transport/);
  });
  it("rejects an unset key environment variable", () => {
    const c = parseProject(custom()).custom!;
    expect(() => resolveModel("ollama-cloud/glm-5.3-flash", c, {})).toThrow("OLLAMA_API_KEY is not set");
  });
});

describe("resolveModel without [models.custom]", () => {
  it("returns pi-ai's model for a known spec", () => {
    const m = resolveModel("anthropic/claude-sonnet-4-5");
    expect([m.provider, m.id]).toEqual(["anthropic", "claude-sonnet-4-5"]);
    expect(customApiKey(m)).toBeUndefined();
  });
  it("throws for an unknown spec", () => {
    expect(() => resolveModel("ollama-cloud/glm-5.3-flash")).toThrow('unknown model "ollama-cloud/glm-5.3-flash"');
    expect(() => resolveModel("nonsense")).toThrow("unknown model");
  });
});

describe("a custom model's extra headers", () => {
  it("are carried on the Model the transport builds", () => {
    const custom = {
      provider: "opencode-go", model: "deepseek-v4.1-flash", api: "openai-completions", baseUrl: "https://opencode.ai/inference/go/openai/v1",
      apiKeyEnv: "OPENCODE_GO_API_KEY", contextWindow: 1000, maxTokens: 100, reasoning: false, input: ["text"] as ("text" | "image")[],
      cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, headers: { "x-opencode-session": "agent-swarm" },
    };
    const m: any = buildCustomModel(custom as any, { OPENCODE_GO_API_KEY: "k" } as any);
    expect(m.headers).toEqual({ "x-opencode-session": "agent-swarm" });
    expect(m.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
  });
});

describe("the startup label names the provider and the model it will use (#owner 2026-12-27)", () => {
  it("a pinned snapshot is what the label says", async () => {
    const { providerLabel } = await import("../src/model.js");
    const custom = { provider: "ollama-cloud", model: "deepseek-v4.1-flash:1214", api: "openai-completions", baseUrl: "https://ollama.com/v1", apiKeyEnv: "K", contextWindow: 1, maxTokens: 1, reasoning: true, input: ["text" as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    expect(providerLabel({ custom, alternates: [], unavailable: [] })).toBe("ollama-cloud/deepseek-v4.1-flash:1214");
    expect(providerLabel({ custom: { ...custom, provider: "x" }, alternates: [], unavailable: ["x"] })).toBe("x/deepseek-v4.1-flash:1214");
  });
});
