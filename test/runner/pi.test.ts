import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PiAdapter, newPiTurn, parsePiRecord, piArgs, piModelsJson, type PiProvider } from "../../src/runner/pi.js";
import type { RunnerConfig } from "../../src/runner/config.js";
import { Runner, type RunnerOptions } from "../../src/runner/runner.js";
import { FakeHomeserver } from "../channel/fake-homeserver.js";

const ROOM = "!room:test", SLOT = "@w1:test", LEAD = "@lead:test", SUPER = "@super:test", ROOT = "$root";
const FAKE = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
const PROVIDER: PiProvider = { name: "ollama-cloud", baseUrl: "https://ollama.com/v1", api: "openai-completions", apiKeyEnv: "OLLAMA_API_KEY", model: "deepseek-v4.1-flash" };
const thread = (body: string) => ({ msgtype: "m.text", body, "m.mentions": { user_ids: [SLOT] }, "m.relates_to": { rel_type: "m.thread", event_id: ROOT } });

let hs: FakeHomeserver, ac: AbortController, dir: string, logs: string[], code: Promise<number> | undefined;
const cfg = (): RunnerConfig => ({ homeserver: hs.url, userId: SLOT, accessToken: "tok", roomId: ROOM, threadRoot: ROOT, lead: LEAD, allowedSenders: [LEAD, SUPER], wakeBudget: { max: 3, windowSeconds: 600 } });
const start = (o: Partial<RunnerOptions> = {}): Promise<number> => {
  const adapter = new PiAdapter({ command: [process.execPath, FAKE], provider: PROVIDER, agentDir: join(dir, "pi"), killGraceMs: 200 });
  code = new Runner(cfg(), { adapter, log: (l) => logs.push(l), pollTimeoutMs: 2000, retryMs: 5, maxRetryMs: 20, ...o }).run(ac.signal);
  return code;
};
const until = async (f: () => boolean) => { for (let i = 0; i < 600 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
const ready = () => until(() => hs.syncQueries.length >= 2);

// same isolation as runner.test.ts: the runner reads `<cwd>/.agent/state`, which the checkout shares
let cwdBefore = process.cwd();
beforeEach(async () => {
  cwdBefore = process.cwd();
  dir = mkdtempSync(join(tmpdir(), "pi-adapter-"));
  process.chdir(dir);
  hs = new FakeHomeserver(ROOM, "tok"); await hs.start(); ac = new AbortController(); logs = []; code = undefined;
});
afterEach(async () => { ac.abort(); if (code) await code; await hs.stop(); process.chdir(cwdBefore); rmSync(dir, { recursive: true, force: true }); });

describe("pi adapter through the runner", () => {
  it("one process and one session across turns; each turn's final answer is posted mentioning the lead", async () => {
    start();
    await ready();
    hs.add(LEAD, thread("first"), "$m1");
    await until(() => hs.sent.length === 1);
    hs.add(LEAD, thread("second SLOW"), "$m2");
    await until(() => hs.sent.length === 2);
    expect(hs.sent.map((c) => [c.body, c["m.mentions"].user_ids])).toEqual([
      [`done 1: [message from ${LEAD}, event $m1]\nfirst`, [LEAD]],
      [`done 2: [message from ${LEAD}, event $m2]\nsecond SLOW`, [LEAD]],
    ]);
    expect(logs).toContain('cli: tool_use bash {"command":"echo hi"}');
    expect(logs).toContain("cli: tool_result hi\n");
    expect(logs.filter((l) => l.startsWith("cli: result stop=stop ok=true tokens_in=157"))).toHaveLength(2);
  });

  it("a provider error ends the turn in an error: posted with the server's message, the runner exits 1", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("ERR"), "$e");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toBe('The worker stopped: a turn ended in an error (401: {"message":"Unauthorized"})\n\n(it wrote nothing to stderr)');
    expect(hs.sent[0]["m.mentions"]).toEqual({ user_ids: [LEAD] });
  });

  it("an error that pi retried to success is no error; one it gave up on is", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("RETRY"), "$r");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe("recovered 1");
    expect(logs.some((l) => l.startsWith("cli: retry 1/3"))).toBe(true);
    hs.add(LEAD, thread("GIVEUP"), "$g");
    expect(await c).toBe(1);
    expect(hs.sent[1].body).toContain("a turn ended in an error (529 overloaded)");
  });

  it("a prompt pi refuses is a failed turn", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("REJECT"), "$x");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toContain("a turn ended in an error (Agent is already processing)");
  });

  it("an aborted run is a failed turn", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("ABORT"), "$a");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toContain("a turn ended in an error (aborted)");
  });

  it("a crash is posted with the last stderr lines and the runner exits 1", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("CRASH"), "$c");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toBe("The worker stopped: the CLI exited with code 3.\n\nLast lines of its stderr:\nboom line 1\nboom line 2");
  });

  it("a clean exit says the worker stopped, exit 0", async () => {
    const c = start();
    await ready();
    hs.add(LEAD, thread("QUIT"), "$q");
    expect(await c).toBe(0);
    expect(hs.sent[0].body).toBe("The worker stopped: the CLI exited normally.");
  });

  it("a hung turn is cut off and posted", async () => {
    const c = start({ turnTimeoutMs: 100 });
    await ready();
    hs.add(LEAD, thread("HANG"), "$h");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toBe("The worker stopped: a turn took longer than 0.1 s and was cut off\n\n(it wrote nothing to stderr)");
  });

  it("records are split on LF only: U+2028 inside an answer survives", async () => {
    start();
    await ready();
    hs.add(LEAD, thread("SEPARATOR"), "$s");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe("before after 1");
  });

  it("a long answer is split like any other", async () => {
    start();
    await ready();
    hs.add(LEAD, thread("LONG"), "$l");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe("line of text\n".repeat(40));
  });

  it("the endpoint reaches pi as models.json in its own agent directory, and the key only by name", async () => {
    start();
    await ready();
    hs.add(LEAD, thread("ENV"), "$v");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe(`dir=${join(dir, "pi")} args=--mode rpc --no-session --offline --no-mcp --no-extensions --provider ollama-cloud --model deepseek-v4.1-flash`);
    const file = join(dir, "pi", "models.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ providers: { "ollama-cloud": { baseUrl: "https://ollama.com/v1", api: "openai-completions", apiKey: "$OLLAMA_API_KEY", models: [{ id: "deepseek-v4.1-flash" }] } } });
  });
});

describe("pi adapter failures that need no homeserver traffic", () => {
  it("a command that does not exist is a crash with code 127", async () => {
    const p = new PiAdapter({ command: ["/nonexistent/pi-for-test"], provider: PROVIDER, agentDir: join(dir, "pi") }).spawn();
    expect((await p.exit).code).toBe(127);
  });

  it("builds the command line and models.json", () => {
    expect(piArgs({ command: ["pi"], provider: PROVIDER, agentDir: "x", extraArgs: ["--thinking", "off"] })).toEqual(["--mode", "rpc", "--no-session", "--offline", "--no-mcp", "--no-extensions", "--provider", "ollama-cloud", "--model", "deepseek-v4.1-flash", "--thinking", "off"]);
    expect(piModelsJson(PROVIDER)).toContain('"apiKey": "$OLLAMA_API_KEY"');
  });
});

describe("the records pi 1.5.0 really prints (captured 2026-12-01, trimmed)", () => {
  const feed = (records: unknown[]) => { const t = newPiTurn(); return records.flatMap((r) => parsePiRecord(r, t)); };
  const usage = { input: 2695, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 2698, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: false } };

  it("a plain answer: the text of the last assistant message at agent_settled", () => {
    expect(feed([
      { id: "p1", type: "response", command: "prompt", success: true, data: { disposition: "started" } },
      { type: "agent_start" }, { type: "turn_start" },
      { type: "message_end", message: { role: "user", content: [{ type: "text", text: "Reply with exactly the word: ok" }] } },
      { type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" } },
      { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage, stopReason: "stop" } },
      { type: "turn_end", message: {}, toolResults: [] }, { type: "agent_end", messages: [], willRetry: false }, { type: "agent_settled", aborted: false },
    ])).toEqual([
      { kind: "log", line: "assistant: ok" },
      { kind: "log", line: "result stop=stop ok=true tokens_in=2695 tokens_out=3" },
      { kind: "turn_end", ok: true, text: "ok", denials: [] },
    ]);
  });

  it("a 401 from the provider: an assistant message with stopReason error", () => {
    const events = feed([
      { type: "message_end", message: { role: "assistant", content: [], usage, stopReason: "error", errorMessage: '401: {"message":"Unauthorized","type":"api_error"}' } },
      { type: "agent_settled", aborted: false },
    ]);
    expect(events[events.length - 1]).toEqual({ kind: "turn_end", ok: false, text: '401: {"message":"Unauthorized","type":"api_error"}', denials: [] });
  });

  it("a tool call and its result", () => {
    expect(feed([
      { type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: "echo hi-from-pi" } },
      { type: "tool_execution_end", toolCallId: "c", toolName: "bash", result: { content: [{ type: "text", text: "hi-from-pi\n" }] }, isError: false, durationMs: 7 },
      { type: "response", command: "prompt", success: false, error: "no" },
    ])).toEqual([
      { kind: "log", line: 'tool_use bash {"command":"echo hi-from-pi"}' },
      { kind: "log", line: "tool_result hi-from-pi\n" },
      { kind: "log", line: "response prompt failed: no" },
      { kind: "turn_end", ok: false, text: "no", denials: [] },
    ]);
  });

  it("the turn's counters start again after each settle", () => {
    const t = newPiTurn();
    parsePiRecord({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "a" }], usage, stopReason: "stop" } }, t);
    parsePiRecord({ type: "agent_settled", aborted: false }, t);
    expect(parsePiRecord({ type: "agent_settled", aborted: false }, t)[1]).toEqual({ kind: "turn_end", ok: false, text: "the turn produced no answer", denials: [] });
  });
});

describe("--pi-auth self (issue #129)", () => {
  it("is read from the flag the CLI stores, so a pi worker does not demand an api-key-env", async () => {
    // The bug: the argument parser stores `pi-auth`, and the check read `auth`, so every pi worker exited 2.
    const { piArgs, piModelsJson } = await import("../../src/runner/pi.js");
    expect(piArgs({ command: ["pi"], agentDir: "/tmp/x", provider: { name: "openai-codex", model: "gpt-6.2-astra", baseUrl: "", api: "", apiKeyEnv: "", apiKey: "", selfAuth: true } as any, extraArgs: ["--thinking", "low"] }))
      .toEqual(["--mode", "rpc", "--no-session", "--offline", "--no-mcp", "--no-extensions", "--provider", "openai-codex", "--model", "gpt-6.2-astra", "--thinking", "low"]);
    // with its own auth there is no models.json to write (a written one would replace pi's own provider entry)
    expect(piModelsJson({ name: "x", model: "y", baseUrl: "", api: "", apiKeyEnv: "", apiKey: "" } as any)).toContain("providers");
  });
});
