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

describe("the session-affinity option and the agent key (#300)", () => {
  it("session_affinity sets compat.sendSessionAffinityHeaders; without it there is none", () => {
    const on = parseProject(custom("session_affinity = true")).custom!;
    const m = buildCustomModel(on, env);
    expect((m.compat as any)?.sendSessionAffinityHeaders).toBe(true);
    const off = buildCustomModel(parseProject(custom()).custom!, env);
    expect((off.compat as any)?.sendSessionAffinityHeaders).toBeUndefined();
    expect((off.compat as any)?.thinkingFormat).toBeUndefined();
  });

  it("one key per agent, the same across its runs and different between agents; a provider without either gets none", async () => {
    const { agentSessionKey, sessionIdFor } = await import("../src/model.js");
    const a1 = agentSessionKey("shinaoka-projects", "lead:koushi");
    const a2 = agentSessionKey("shinaoka-projects", "lead:koushi");
    const b = agentSessionKey("shinaoka-projects", "lead:hpc");
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).toMatch(/^[0-9a-f]{32}$/);
    // no room, thread or person in it
    expect(a1).not.toContain("koushi");
    const fw = buildCustomModel(parseProject(custom("session_affinity = true")).custom!, env);
    expect(sessionIdFor(fw, a1)).toEqual({ sessionId: a1 });
    const cc = buildCustomModel(parseProject(custom('session_header = "CommandCode-Session-Id"')).custom!, env);
    expect(sessionIdFor(cc, a1)).toEqual({ sessionId: a1, sessionHeader: "CommandCode-Session-Id" });
    const plain = buildCustomModel(parseProject(custom()).custom!, env);
    expect(sessionIdFor(plain, a1)).toBeUndefined();
  });

  it("the transport sends x-session-affinity with the key for an affinity provider", async () => {
    const { streamSimple } = await import("@mariozechner/pi-ai");
    const m = buildCustomModel(parseProject(custom("session_affinity = true")).custom!, env);
    const seen: Array<Headers> = [];
    globalThis.fetch = (async (_url: any, init: any) => { seen.push(new Headers(init.headers)); return new Response(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as any;
    const { agentSessionKey } = await import("../src/model.js");
    const key = agentSessionKey("shinaoka-projects", "superagent");
    await streamSimple(m, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] } as any, { apiKey: "k", sessionId: key, maxTokens: 8 }).result();
    expect(seen[0].get("x-session-affinity")).toBe(key);
    // without the option, the same request carries no affinity header
    const off = buildCustomModel(parseProject(custom()).custom!, env);
    globalThis.fetch = (async (_url: any, init: any) => { seen.push(new Headers(init.headers)); return new Response(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } }); }) as any;
    await streamSimple(off, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] } as any, { apiKey: "k", sessionId: key, maxTokens: 8 }).result();
    expect(seen[1].get("x-session-affinity")).toBeNull();
  });
});

describe("the per-agent continuing session switch (#309)", () => {
  it("reads [session] enabled and refuses a bad agent name", () => {
    const cfg = parseProject(`${custom()}
[session]
enabled = ["lead:koushi", "superagent"]
`);
    expect(cfg.sessionEnabled).toEqual(["lead:koushi", "superagent"]);
    expect(() => parseProject(`${custom()}
[session]
enabled = ["someone"]
`)).toThrow(/superagent or lead:<id>/);
    expect(parseProject(custom()).sessionEnabled).toBeUndefined();
  });
  it("reads [session] body_cache_key in the same way (#308)", () => {
    const s = (v: string) => parseProject(`${custom()}\n[session]\nbody_cache_key = ${v}\n`);
    expect(s('["lead:koushi"]').sessionBodyCacheKey).toEqual(["lead:koushi"]);
    expect(s('["lead:koushi"]').sessionEnabled).toBeUndefined();
    expect(() => s('["someone"]')).toThrow(/body_cache_key entries must be superagent or lead:<id>/);
  });
  it("reads the compaction limits, for all agents and for one (#330)", async () => {
    const { compactionLimits } = await import("../src/session-limits.js");
    const s = (v: string) => parseProject(`${custom()}\n[session]\n${v}\n`);
    const none = parseProject(custom());
    expect(none.sessionCompaction).toBeUndefined();
    expect(compactionLimits(none, "superagent")).toEqual({ compactAtTokens: 250_000, keepTokens: 20_000 });
    const cfg = s('compact_at_tokens = 150000\n[session.agents."lead:hpc"]\ncompact_at_tokens = 100000\nkeep_tokens = 10000');
    expect(compactionLimits(cfg, "superagent")).toEqual({ compactAtTokens: 150_000, keepTokens: 20_000 });
    expect(compactionLimits(cfg, "lead:hpc")).toEqual({ compactAtTokens: 100_000, keepTokens: 10_000 });
    expect(() => s("compact_at_tokens = 20000")).toThrow(/at least 60000/);
    expect(() => s("compact_at_tokens = 1.5")).toThrow(/positive whole number/);
    expect(() => s("keep_tokens = 200000")).toThrow(/at most half/);
    expect(() => s('compact_at_tokens = 100000\n[session.agents."lead:hpc"]\nkeep_tokens = 60000')).toThrow(/lead:hpc.*at most half/);
    expect(() => s("[session.agents.someone]\nkeep_tokens = 1000")).toThrow(/superagent or lead:<id>/);
    expect(() => s('[session.agents."lead:hpc"]\nkeep = 1000')).toThrow(/unknown key "keep"/);
  });
});
