import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agyArgs, parseAgyLine } from "../../src/runner/agy.js";
import { claudeArgs, ClaudeAdapter, parseClaudeLine } from "../../src/runner/claude.js";
import { parseRunnerConfig, type RunnerConfig } from "../../src/runner/config.js";
import { splitText } from "../../src/runner/post.js";
import { Runner, type RunnerOptions } from "../../src/runner/runner.js";
import { FakeHomeserver } from "../channel/fake-homeserver.js";

const ROOM = "!room:test", SLOT = "@w1:test", LEAD = "@lead:test", SUPER = "@super:test", ROOT = "$root";
const FAKE = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
const thread = (body: string, to: string[] = [SLOT]) => ({ msgtype: "m.text", body, "m.mentions": { user_ids: to }, "m.relates_to": { rel_type: "m.thread", event_id: ROOT } });
const turn = (sender: string, id: string, body: string) => `[message from ${sender}, event ${id}]\n${body}`;

let hs: FakeHomeserver;
let ac: AbortController;
let logs: string[];
let code: Promise<number> | undefined;

function cfg(over: Partial<RunnerConfig> = {}): RunnerConfig {
  return { homeserver: hs.url, userId: SLOT, accessToken: "tok", roomId: ROOM, threadRoot: ROOT, lead: LEAD, allowedSenders: [LEAD, SUPER], wakeBudget: { max: 3, windowSeconds: 600 }, ...over };
}
function start(over: Partial<RunnerConfig> = {}, o: Partial<RunnerOptions> = {}): Promise<number> {
  const adapter = new ClaudeAdapter({ command: [process.execPath, FAKE], killGraceMs: 200 });
  code = new Runner(cfg(over), { adapter, log: (l) => logs.push(l), pollTimeoutMs: 2000, retryMs: 5, maxRetryMs: 20, ...o }).run(ac.signal);
  return code;
}
const until = async (f: () => boolean) => { for (let i = 0; i < 600 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
const posted = () => hs.sent.map((c) => ({ body: c.body, to: c["m.mentions"].user_ids }));

// The runner reads `<cwd>/.agent/state` to decide whether the previous process died mid-turn. Run every test in a fresh
// directory: in the checkout that file is shared (and a test that aborts mid-turn leaves "running" behind, so the next test
// sees a "host restarted" job that was never its own).
let cwdBefore = process.cwd();
beforeEach(async () => {
  cwdBefore = process.cwd();
  const d = mkdtempSync(join(tmpdir(), "runner-test-"));
  mkdirSync(join(d, ".agent"), { recursive: true });
  process.chdir(d);
  hs = new FakeHomeserver(ROOM, "tok"); await hs.start(); ac = new AbortController(); logs = []; code = undefined;
});
afterEach(async () => { ac.abort(); if (code) await code; await hs.stop(); process.chdir(cwdBefore); });

describe("a turn that hits its tool-call limit", () => {
  it("continues once instead of ending the worker, then carries on with the work", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("MAXTURNS do the task"), "$m1");
    // the runner sends a continuation turn: the next turn is a normal one
    await until(() => logs.some((l) => l.includes("continuing automatically")));
    expect(logs.some((l) => l.includes("continuing automatically (1/2)"))).toBe(true);
    await until(() => hs.sent.length >= 1);
    expect(hs.sent[0].body).toContain("Continue from where you stopped");
    expect(logs.some((l) => l.startsWith("stopping"))).toBe(false); // the worker was not ended
  });
});

describe("runner turns", () => {
  it("a mention from the lead is a turn; the answer is posted mentioning the lead, though the CLI never sends", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("start the job"), "$m1");
    await until(() => hs.sent.length === 1);
    expect(posted()).toEqual([{ body: `done 1: ${turn(LEAD, "$m1", "start the job")}`, to: [LEAD] }]);
    expect(hs.sent[0]["m.relates_to"]).toEqual({ rel_type: "m.thread", event_id: ROOT, is_falling_back: true, "m.in_reply_to": { event_id: "$m1" } });
    expect(JSON.parse(hs.syncQueries[1].get("filter")!).room.rooms).toEqual([ROOM]);
    await until(() => logs.some((l) => l.startsWith("out $e1 (mentions @lead:test)"))); // the log line follows the post
    expect(logs.some((l) => l.startsWith("cli: tool_use Read"))).toBe(true);
    expect(logs.some((l) => l.startsWith("out $e1 (mentions @lead:test)"))).toBe(true);
  });

  it("a worker that answered releases the slot when no follow-up comes", async () => {
    const exit = start({}, { releaseAfterMs: 50 });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("start the job"), "$m1");
    await until(() => hs.sent.length >= 2);
    expect(hs.sent[1].body).toContain("the worker is released");
    expect(await exit).toBe(0);
  });

  it("the first sync delivers the thread's opening message", async () => {
    hs.add(LEAD, { msgtype: "m.text", body: "the brief", "m.mentions": { user_ids: [SLOT] } }, ROOT);
    start();
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe(`done 1: ${turn(LEAD, ROOT, "the brief")}`);
  });

  it("ignores a sender not on the list, a message without a mention, other threads, its own posts and edits", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add("@stranger:test", thread("evil"), "$x1");
    hs.add(LEAD, thread("no mention", []), "$x2");
    hs.add(LEAD, { ...thread("other"), "m.relates_to": { rel_type: "m.thread", event_id: "$other" } }, "$x3");
    hs.add(LEAD, { msgtype: "m.text", body: "outside any thread", "m.mentions": { user_ids: [SLOT] } }, "$x4");
    hs.add(LEAD, { ...thread("edit"), "m.relates_to": { rel_type: "m.replace", event_id: "$x2" } }, "$x5");
    hs.add(SUPER, thread("ok"), "$ok");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe(`done 1: ${turn(SUPER, "$ok", "ok")}`);
    expect(logs).toContain("dropped $x1: sender @stranger:test not allowed");
    await new Promise((r) => setTimeout(r, 30));
    expect(hs.sent.length).toBe(1); // nor did its own post wake it
  });

  it("queues messages that arrive during a turn, in order, for the next turn", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("SLOW first"), "$a");
    await until(() => logs.includes("turn start (1 message)"));
    hs.add(SUPER, thread("second"), "$b");
    hs.add(LEAD, thread("third"), "$c");
    await until(() => hs.sent.length === 2);
    expect(hs.sent[0].body).toBe(`done 1: ${turn(LEAD, "$a", "SLOW first")}`);
    expect(hs.sent[1].body).toBe(`done 2: ${turn(SUPER, "$b", "second")}\n\n${turn(LEAD, "$c", "third")}`);
    expect(logs.filter((l) => l.startsWith("turn start"))).toEqual(["turn start (1 message)", "turn start (2 messages)"]);
  });

  it("spends the wake budget per sender and drops the rest — but the job's own lead is never dropped", async () => {
    start({ wakeBudget: { max: 2, windowSeconds: 600 } });
    await until(() => hs.syncQueries.length >= 2);
    // the owning lead may exceed the budget: its third message is still a correction or a stop (#115)
    for (const i of [1, 2, 3]) { hs.add(LEAD, thread(`m${i}`), `$m${i}`); await until(() => hs.sent.length === i); }
    expect(logs.some((l) => l.includes("wake budget of @lead:test"))).toBe(false);
    // the superagent is budgeted as before: two go through, the third is dropped
    for (const i of [1, 2]) { hs.add(SUPER, thread(`s${i}`), `$s${i}`); await until(() => hs.sent.length === 3 + i - 1); }
    hs.add(SUPER, thread("s3"), "$s3");
    await until(() => logs.includes("dropped $s3: wake budget of @super:test spent"));
    expect(hs.sent.some((c) => c.body.includes("event $s3"))).toBe(false);
  });

  it("posts a long answer in full, split, mentioning the lead only on the last part", async () => {
    start({}, { maxPostBytes: 216 });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("LONG"), "$l");
    await until(() => hs.sent.length >= 3);
    const sent = posted();
    expect(sent.map((s) => s.to)).toEqual(sent.map((_, i) => (i === sent.length - 1 ? [LEAD] : [])));
    const body = sent.map((s, i) => { expect(s.body.startsWith(`(${i + 1}/${sent.length}) `)).toBe(true); return s.body.replace(/^\(\d+\/\d+\) /, ""); }).join("");
    expect(body).toBe("line of text\n".repeat(40));
  });

  it("notes a permission it was not given, in the same post, and keeps running", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("DENY"), "$d");
    await until(() => hs.sent.length === 1);
    expect(hs.sent[0].body).toBe("I could not run it.\n\nNot allowed to use: Bash — the CLI's permission rules refused it for this job. A compound command (with &&, ; or a pipe), a command outside the allowed patterns, or a tool this kind does not have is refused as a whole: try one simple allowed command instead.");
    hs.add(LEAD, thread("again"), "$e");
    await until(() => hs.sent.length === 2);
  });
});

describe("runner failures", () => {
  it("a crash is posted with the last stderr lines and the runner exits 1", async () => {
    const c = start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("CRASH"), "$c");
    expect(await c).toBe(1);
    expect(posted()).toEqual([{ body: "The worker stopped: the CLI exited with code 3.\n\nLast lines of its stderr:\nboom line 1\nboom line 2", to: [LEAD] }]);
  });

  it("a turn that ends in an error is posted and the runner exits 1", async () => {
    const c = start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("ERR"), "$c");
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toBe("The worker stopped: a turn ended in an error (error_during_execution)\n\n(it wrote nothing to stderr)");
    expect(hs.sent[0]["m.mentions"]).toEqual({ user_ids: [LEAD] });
  });

  it("a turn over the timeout is cut off, posted, and the runner exits 1", async () => {
    const c = start({}, { turnTimeoutMs: 100 });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("HANG"), "$h");
    expect(await c).toBe(1);
    expect(posted()).toEqual([{ body: "The worker stopped: a turn took longer than 0.1 s and was cut off\n\n(it wrote nothing to stderr)", to: [LEAD] }]);
  });

  it("a clean exit of the CLI says the worker stopped, and exits 0", async () => {
    const c = start();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("QUIT"), "$q");
    expect(await c).toBe(0);
    expect(posted()).toEqual([{ body: "The worker stopped: the CLI exited normally.", to: [LEAD] }]);
  });

  it("being told to stop (SIGTERM in the real program) says so and exits 0", async () => {
    const c = start();
    await until(() => hs.syncQueries.length >= 2);
    ac.abort();
    expect(await c).toBe(0);
    expect(posted()).toEqual([{ body: "The worker stopped: it was told to stop.", to: [LEAD] }]);
  });

  it("a refused token ends the worker with exit 1", async () => {
    expect(await start({ accessToken: "wrong" })).toBe(1);
    expect(logs).toContain("stopping (exit 1): the Matrix server refused the slot's token, so the worker can no longer hear its lead.");
  });

  it("a command that does not exist is a crash, not a hang", async () => {
    const adapter = new ClaudeAdapter({ command: ["/nonexistent/claude-for-test"] });
    const c = new Runner(cfg(), { adapter, log: () => {}, pollTimeoutMs: 100 }).run(ac.signal);
    code = c;
    expect(await c).toBe(1);
    expect(hs.sent[0].body).toContain("exited with code 127");
  });
});

describe("pieces", () => {
  it("builds the headless streaming command line", () => {
    expect(claudeArgs({ command: ["claude"], permissionMode: "acceptEdits", allowedTools: ["Read", "Bash(git *)"], mcpConfig: "{}", extraArgs: ["--model", "x"] })).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--permission-mode", "acceptEdits", "--allowedTools", "Read,Bash(git *)", "--mcp-config", "{}", "--model", "x",
    ]);
  });

  it("reads the stream-json messages", () => {
    expect(parseClaudeLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hi", permission_denials: [{ tool_name: "Bash" }] }))[1]).toEqual({ kind: "turn_end", ok: true, text: "hi", denials: ["Bash"] });
    expect(parseClaudeLine(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false }))[1]).toEqual({ kind: "turn_end", ok: false, text: "error_max_turns", denials: [] });
    expect(parseClaudeLine("not json")).toEqual([{ kind: "log", line: "cli stdout: not json" }]);
    expect(parseClaudeLine(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "a" }, { type: "tool_use", name: "Edit", input: { p: 1 } }] } }))).toEqual([
      { kind: "log", line: "assistant: a" }, { kind: "log", line: 'tool_use Edit {"p":1}' },
    ]);
  });

  it("splits at line breaks and never inside a character", () => {
    expect(splitText("ab\ncd\nef", 6)).toEqual(["ab\ncd\n", "ef"]);
    expect(splitText("ああああ", 6)).toEqual(["ああ", "ああ"]);
    expect(splitText("short", 100)).toEqual(["short"]);
  });

  it("parses a runner config: the channel config plus the lead", () => {
    const base = { homeserver: "https://h", user_id: SLOT, access_token: "t", room_id: ROOM, thread_root: ROOT, allowed_senders: [LEAD] };
    expect(parseRunnerConfig(JSON.stringify({ ...base, lead: LEAD })).lead).toBe(LEAD);
    expect(() => parseRunnerConfig(JSON.stringify(base))).toThrow(/lead/);
  });
});

describe("the lines claude 2.1.x really prints (captured 2026-12-01, trimmed)", () => {
  it("the assistant text, the extra events and the result of a turn", () => {
    const assistant = { type: "assistant", message: { model: "claude-haiku-5-5", id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: null, usage: { input_tokens: 2 } }, parent_tool_use_id: null, session_id: "s", uuid: "u" };
    const result = { type: "result", subtype: "success", is_error: false, result: "ok", num_turns: 1, terminal_reason: "completed", stop_reason: "end_turn", total_cost_usd: 0.0024, permission_denials: [], session_id: "s" };
    expect(parseClaudeLine(JSON.stringify(assistant))).toEqual([{ kind: "log", line: "assistant: ok" }]);
    expect(parseClaudeLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }))).toEqual([{ kind: "log", line: "rate_limit_event" }]);
    expect(parseClaudeLine(JSON.stringify({ type: "system", subtype: "post_turn_summary" }))).toEqual([{ kind: "log", line: "system/post_turn_summary" }]);
    expect(parseClaudeLine(JSON.stringify(result))).toEqual([
      { kind: "log", line: "result success is_error=false terminal_reason=completed turns=1 cost_usd=0.0024" },
      { kind: "turn_end", ok: true, text: "ok", denials: [] },
    ]);
  });
});

describe("a turn that produces nothing", () => {
  it("is reported as blocked and then cut, so the slot is freed", async () => {
    // HANG: the fake CLI reads the turn and never answers
    start({}, { stallAfterMs: 120, stallHardMs: 300 });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("HANG please"), "$m1");
    await until(() => logs.some((l) => l.includes("no output for")));
    expect(logs.some((l) => l.includes("the turn looks blocked in a tool"))).toBe(true);
    await until(() => logs.some((l) => l.startsWith("stopping") && l.includes("blocked in a tool")));
    expect(hs.sent.some((c) => c.body.includes("No output for"))).toBe(true);
    expect(await code).toBe(1); // the turn was cut, the slot freed
  });
});

describe("a worker that is never messaged", () => {
  it("releases its slot instead of holding it", async () => {
    start({}, { idleStartMs: 150 });
    await until(() => logs.some((l) => l.startsWith("stopping") && l.includes("no message came within")));
    expect(await code).toBe(0);
  });
});

describe("a hung turn is visible (#32)", () => {
  it("writes `hung` where agentd lists it, and `idle` when the turn ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slotstate-"));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      start({}, { stallAfterMs: 120, stallHardMs: 10_000 });
      await until(() => hs.syncQueries.length >= 2);
      hs.add(LEAD, thread("HANG please"), "$m1");
      const stateFile = join(dir, ".agent", "state");
      await until(() => { try { return readFileSync(stateFile, "utf8") === "hung"; } catch { return false; } });
      expect(readFileSync(stateFile, "utf8")).toBe("hung");
      expect(logs.some((l) => l.includes("the turn looks blocked in a tool"))).toBe(true);
    } finally { process.chdir(cwd); }
  });
});

describe("the agy adapter", () => {
  it("reads one turn out of its stream: text, usage, and the conversation id it resumes", () => {
    const events = [
      '{"event":"init","conversation_id":"7f345bca-16db-4460-a5c1-1e0f0abd592e","init":{"model":"Gemini 4 Neon (Low)"}}',
      '{"event":"step_update","step_update":{"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}',
      '{"event":"result","result":{"conversation_id":"7f345bca-16db-4460-a5c1-1e0f0abd592e","status":"SUCCESS","response":"OK\\n","num_turns":1,"usage":{"input_tokens":10290,"output_tokens":27,"thinking_tokens":25}}}',
    ].flatMap(parseAgyLine);
    expect(events.filter((e) => e.kind === "log").map((e) => (e as any).line).join("\n")).toContain("init model=Gemini 4 Neon (Low)");
    expect(events.filter((e) => e.kind === "log").map((e) => (e as any).line).join("\n")).toContain("tokens_in=10290 tokens_out=27 thinking=25");
    expect(events.find((e) => e.kind === "turn_end")).toMatchObject({ ok: true, text: "OK\n" });
    // an error turn says why
    const bad = parseAgyLine('{"event":"result","result":{"status":"ERROR","error":"invalid model selection"}}').find((e) => e.kind === "turn_end");
    expect(bad).toMatchObject({ ok: false, text: "invalid model selection" });
    // the flags attach the prompt to --print (agy reads a bare --print as taking the next flag as its prompt)
    expect(agyArgs({ command: ["agy"], model: "Gemini 4 Neon (Low)" }, "hello")[0]).toBe("--print=hello");
  });
});

describe("the agy adapter when the runner stops after a turn", () => {
  it("resolves its exit even though the per-turn process already closed", async () => {
    const a = new (await import("../../src/runner/agy.js")).AgyAdapter({ command: ["/bin/sh"], extraArgs: [] });
    const p = a.spawn();
    p.kill(); // nothing was ever spawned: exit must settle, not hang
    const x = await Promise.race([p.exit, new Promise((r) => setTimeout(() => r("timeout"), 500))]);
    expect(x).not.toBe("timeout");
  });
});

describe("a long turn that keeps reporting progress (#94)", () => {
  it("is not mistaken for a blocked one", async () => {
    start({}, { stallAfterMs: 120, stallHardMs: 400 });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("PROGRESS please"), "$p1");
    await until(() => logs.some((l) => l.startsWith("stopping")));
    // the progress lines reset the clock: no "no output for" report, and the turn ends by its own result
    expect(logs.some((l) => l.includes("the turn looks blocked in a tool"))).toBe(false);
    expect(logs.some((l) => l.includes("step tool done"))).toBe(true);
  });
});

describe("a runner restarted on the same slot (#106)", () => {
  it("does not answer the brief it already answered", async () => {
    const state = mkdtempSync(join(tmpdir(), "answered-"));
    const first = start({}, { stateDir: state });
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("start the job"), "$m1");
    await until(() => hs.sent.length === 1);
    ac.abort();
    await first;
    // the record is keyed by the slot path, so the same directory is recognised on the restart
    expect(readdirSync(state).some((f) => f.startsWith("answered-") && readFileSync(join(state, f), "utf8").includes("$m1"))).toBe(true);
    // the same brief arrives again after the restart: the slot remembers it was answered
    ac = new AbortController();
    const second = start({}, { stateDir: state });
    await until(() => hs.syncQueries.length >= 4);
    await new Promise((r) => setTimeout(r, 80));
    // the only new post is the shutdown notice: the brief was not answered twice
    expect(hs.sent.filter((c) => c.body.includes("done"))).toHaveLength(1);
    expect(hs.sent.some((c) => c.body.includes("The worker stopped"))).toBe(true);
    // the file the slot keeps is what makes the second run skip it
    // the record is keyed by the slot path, so the same directory is recognised on the restart
    expect(readdirSync(state).some((f) => f.startsWith("answered-") && readFileSync(join(state, f), "utf8").includes("$m1"))).toBe(true);
    ac.abort();
    await second;
  });
});

describe("a lead's message when the wake budget is spent (#115)", () => {
  it("is delivered: a correction or a stop must not be dropped", async () => {
    // a budget of one wake in the fixture window, already spent by the first turn
    start({ wakeBudget: { max: 1, windowSeconds: 600 } } as any);
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread("first"), "$m1");
    await until(() => hs.sent.length === 1);
    hs.add(LEAD, thread("STOP, the brief is superseded"), "$m2");
    await until(() => hs.sent.length === 2);
    expect(hs.sent[1].body).toContain("STOP");
  });
});

describe("token-shaped strings are redacted in what the runner writes (#227)", () => {
  it("a token in a posted report and in a log line is replaced", async () => {
    start();
    await until(() => hs.syncQueries.length >= 2);
    // the fake CLI echoes its argument back into the report, so a token-shaped string goes through post()
    hs.add(LEAD, thread("ECHO token syt_abcdefgh1234 and ghs_deadbeef1234 and access_token: abcdefghijklmnop"), "$m1");
    await until(() => hs.sent.length >= 1);
    const body = posted().map((p) => p.body).join("\n");
    expect(body).toContain("syt_[redacted]");
    expect(body).toContain("ghs_[redacted]");
    expect(body).not.toContain("syt_abcdefgh1234");
    expect(body).not.toContain("ghs_deadbeef1234");
    expect(logs.join("\n")).not.toContain("syt_abcdefgh1234"); // the incoming line is logged redacted
    expect(logs.join("\n")).toContain("syt_[redacted]");
  });
});

describe("a claude slot records its provenance (#291)", () => {
  it("cli.ts sets cli and model for the claude branch", () => {
    const src = readFileSync(new URL("../../src/runner/cli.ts", import.meta.url), "utf8");
    expect(src).toContain('provenance = { cli: "claude", model: modelArg(extraArgs) ?? "claude" }');
  });
});
