import { describe, expect, it } from "vitest";
import { KoushiCli } from "../src/matrix/koushi.js";
import { loadConfig, parseProject } from "../src/config.js";

describe("Koushi adapter", () => {
  it("long-polls wait_for_mentions with the cursor and maps the entries", async () => {
    const calls: Array<{ args: string[]; stdin: any }> = [];
    const k = new KoushiCli({
      command: "koushi", accountId: "ACC",
      exec: async (_c, args, stdin) => {
        calls.push({ args, stdin: JSON.parse(stdin) });
        return JSON.stringify({ structuredContent: { mentions: [{ cursor: "c2", account_id: "ACC", room_id: "!r", event_id: "$e", sender_id: "@o:x", timestamp_ms: 5, thread_root_event_id: null, kind: "mention" }], cursor: "c2", coverage: "exact_mentions" } });
      },
    });
    const r = await k.waitForMentions("c1", 25_000);
    expect(calls[0].args.slice(0, 3)).toEqual(["wait_for_mentions", "--args-stdin", "--json"]);
    expect(calls[0].stdin).toEqual({ account_id: "ACC", cursor: "c1", timeout_ms: 25_000 });
    expect(r).toEqual({ cursor: "c2", mentions: [{ cursor: "c2", roomId: "!r", eventId: "$e", senderId: "@o:x", timestampMs: 5, threadRoot: null, kind: "mention" }] });
  });

  it("sends into a thread, or as a new message, with the mentions written into the text", async () => {
    const calls: any[] = [];
    const k = new KoushiCli({ command: "koushi", accountId: "ACC", exec: async (_c, args, stdin) => { calls.push([args[0], JSON.parse(stdin)]); return JSON.stringify({ event_id: "$new" }); } });
    expect(await k.send({ roomId: "!r", threadRoot: "$t", body: "hi", mentions: ["@w1:x"] })).toEqual({ eventId: "$new" });
    await k.send({ roomId: "!r", body: "top", mentions: [] });
    expect(calls[0][0]).toBe("send_thread_reply");
    expect(calls[0][1]).toMatchObject({ room_id: "!r", thread_root_event_id: "$t", body: "@w1:x hi" });
    expect(calls[1][0]).toBe("send_message");
    expect(calls[1][1].body).toBe("top");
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
  });
});
