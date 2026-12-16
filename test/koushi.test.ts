import { describe, expect, it } from "vitest";
import { KoushiCli, KoushiError, execWithStdin, koushiErrorCode } from "../src/matrix/koushi.js";
import { loadConfig, parseProject } from "../src/config.js";

/** What `koushi <tool> --args-stdin --json` prints (crates/koushi-mcp/src/cli/mod.rs): the structured content under `result`. */
const envelope = (tool: string, result: unknown, accountId?: string) =>
  JSON.stringify({ schema_version: 1, tool, result, ...(accountId ? { account_id: accountId } : {}) });

describe("Koushi adapter, against the CLI's real envelope", () => {
  it("long-polls wait_for_mentions with the cursor; the mention list and the cursor come from `result`", async () => {
    const calls: Array<{ args: string[]; stdin: any }> = [];
    const k = new KoushiCli({
      command: "koushi", accountId: "ACC",
      exec: async (_c, args, stdin) => {
        calls.push({ args, stdin: JSON.parse(stdin) });
        return envelope("wait_for_mentions", { mentions: [{ cursor: "c2", account_id: "ACC", room_id: "!r", event_id: "$e", sender_id: "@o:x", timestamp_ms: 5, thread_root_event_id: null, kind: "mention" }], cursor: "c2", coverage: "exact_mentions" }, "ACC");
      },
    });
    const r = await k.waitForMentions("c1", 25_000);
    expect(calls[0].args.slice(0, 3)).toEqual(["wait_for_mentions", "--args-stdin", "--json"]);
    expect(calls[0].stdin).toEqual({ account_id: "ACC", cursor: "c1", timeout_ms: 25_000 });
    expect(r).toEqual({ cursor: "c2", mentions: [{ cursor: "c2", roomId: "!r", eventId: "$e", senderId: "@o:x", timestampMs: 5, threadRoot: null, kind: "mention" }] });
  });

  it("reads the message body from `result`", async () => {
    const k = new KoushiCli({ command: "koushi", accountId: "ACC", exec: async () => envelope("get_message", { room_id: "!r", event_id: "$e", sender_id: "@o:x", timestamp_ms: 7, body: "hello", thread_root_event_id: "$t" }, "ACC") });
    expect(await k.getMessage("!r", "$e")).toEqual({ eventId: "$e", roomId: "!r", senderId: "@o:x", timestampMs: 7, body: "hello", threadRoot: "$t" });
  });

  it("sends into a thread, or as a new message, and returns the event id from `result`", async () => {
    const calls: any[] = [];
    const k = new KoushiCli({ command: "koushi", accountId: "ACC", exec: async (_c, args, stdin) => { calls.push([args[0], JSON.parse(stdin)]); return envelope(args[0], { event_id: "$new" }, "ACC"); } });
    expect(await k.send({ roomId: "!r", threadRoot: "$t", body: "hi", mentions: ["@w1:x"] })).toEqual({ eventId: "$new" });
    await k.send({ roomId: "!r", body: "top", mentions: [] });
    expect(calls[0][0]).toBe("send_thread_reply");
    expect(calls[0][1]).toMatchObject({ room_id: "!r", thread_root_event_id: "$t", body: "@w1:x hi" });
    expect(calls[1][0]).toBe("send_message");
    expect(calls[1][1].body).toBe("top");
  });

  it("an envelope without `result` (or for another tool) is an error, not an empty answer", async () => {
    const bare = new KoushiCli({ command: "koushi", accountId: "ACC", exec: async () => JSON.stringify({ mentions: [], cursor: "c" }) });
    await expect(bare.waitForMentions(undefined, 1000)).rejects.toMatchObject({ code: "bad_output" });
    const other = new KoushiCli({ command: "koushi", accountId: "ACC", exec: async () => envelope("send_message", { event_id: "$x" }) });
    await expect(other.getMessage("!r", "$e")).rejects.toMatchObject({ code: "bad_output" });
  });

  it("a tool error is a non-zero exit with `koushi: <code>` on stderr; the code is surfaced", () => {
    expect(koushiErrorCode("koushi: koushi_unavailable\n")).toBe("koushi_unavailable");
    expect(koushiErrorCode("something else")).toBeUndefined();
    const e = new KoushiError("send_message", "timeout");
    expect(e.message).toBe("koushi send_message: timeout");
  });

  it("the real process path: a failing command rejects with the stderr code", async () => {
    const script = "echo 'koushi: room_not_found' >&2; exit 3";
    await expect(execWithStdin("sh", ["-c", script, "send_message"], "{}")).rejects.toMatchObject({ code: "room_not_found" });
  });

  it("a command that exits without reading its large input is an ordinary failure, not an asynchronous EPIPE", async () => {
    const script = "echo 'koushi: room_not_found' >&2; exit 3";
    for (let i = 0; i < 10; i++) await expect(execWithStdin("sh", ["-c", script, "send_message"], "x".repeat(200_000))).rejects.toMatchObject({ code: "room_not_found" });
  });
});

describe("example configuration", () => {
  it("loads, with placeholder values", () => {
    const c = loadConfig(new URL("../examples/config", import.meta.url).pathname);
    expect(c.project.name).toBe("example-project");
    expect(c.schedules.map((s) => [s.id, s.schedule])).toEqual([["repo-patrol", "*/10 * * * *"]]);
    expect(Object.keys(c.subagents)).toEqual(["reviewer"]);
    expect(c.rules).toContain("## rules/00-persona.md");
    expect(c.project.github.members).toEqual([]);
  });

  it("reads [github] members, and rejects a malformed list", () => {
    const base = 'name = "n"\n[models]\nsuperagent = "a/b"\n[matrix]\naccount_id = "A"\nowner = "@o:x"\nowner_room = "!r:x"\n';
    expect(parseProject(base + '[github]\nmembers = ["alice", "bob"]\n').github.members).toEqual(["alice", "bob"]);
    expect(parseProject(base).github.members).toEqual([]);
    expect(() => parseProject(base + "[github]\nmembers = [1]\n")).toThrow("github.members");
    // #171: the deployment's own App login (the App slug; `[bot]` is accepted too at classification time)
    expect(parseProject(base + '[github]\nbot = "agent-swarm-shinaoka"\n').github.bot).toBe("agent-swarm-shinaoka");
    expect(parseProject(base).github.bot).toBeUndefined();
  });
});
