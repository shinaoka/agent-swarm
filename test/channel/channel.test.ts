import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WakeBudget } from "../../src/channel/budget.js";
import { parseChannelConfig, type ChannelConfig } from "../../src/channel/config.js";
import { WorkerChannel } from "../../src/channel/server.js";
import { FakeHomeserver } from "./fake-homeserver.js";

const ROOM = "!room:test", SLOT = "@w1:test", LEAD = "@lead:test", SUPER = "@super:test", ROOT = "$root";
const thread = (extra: Record<string, any> = {}, to: string[] = [SLOT]) => ({
  msgtype: "m.text", body: "hi", "m.mentions": { user_ids: to },
  "m.relates_to": { rel_type: "m.thread", event_id: ROOT }, ...extra,
});

let hs: FakeHomeserver;
let ac: AbortController;
let notes: Array<{ content: string; meta: Record<string, string> }>;
let client: Client;
let channel: WorkerChannel;
let running: Promise<void>;

function cfg(over: Partial<ChannelConfig> = {}): ChannelConfig {
  return { homeserver: hs.url, userId: SLOT, accessToken: "tok", roomId: ROOM, threadRoot: ROOT, allowedSenders: [LEAD, SUPER], wakeBudget: { max: 2, windowSeconds: 600 }, ...over };
}

async function boot(over: Partial<ChannelConfig> = {}) {
  channel = new WorkerChannel(cfg(over), { log: () => {}, pollTimeoutMs: 2000, retryMs: 5, maxRetryMs: 20 });
  client = new Client({ name: "fake", version: "0" }, { capabilities: {} });
  client.fallbackNotificationHandler = async (n) => { notes.push(n.params as any); };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([channel.server.connect(a), client.connect(b)]);
  running = channel.run(ac.signal);
}
const until = async (f: () => boolean) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };

beforeEach(async () => {
  hs = new FakeHomeserver(ROOM, "tok"); await hs.start();
  ac = new AbortController(); notes = [];
});
afterEach(async () => { ac.abort(); await running; await client.close(); await hs.stop(); });

describe("channel", () => {
  it("declares the channel capability, instructions and both tools", async () => {
    await boot();
    expect(client.getServerCapabilities()?.experimental).toEqual({ "claude/channel": {} });
    expect(client.getInstructions()).toContain("matrix_send");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["matrix_send", "matrix_read"]);
  });

  it("delivers a mention from the lead at once, with sender and ids", async () => {
    await boot();
    await until(() => hs.syncQueries.length >= 2); // now parked in a long poll
    hs.add(LEAD, thread({ body: "start the job" }), "$m1");
    await until(() => notes.length === 1);
    expect(notes).toEqual([{ content: "start the job", meta: { sender: LEAD, event_id: "$m1", thread_root: ROOT } }]);
    const q = hs.syncQueries[1];
    expect(q.get("since")).toBe("0");
    expect(JSON.parse(q.get("filter")!).room.rooms).toEqual([ROOM]);
  });

  it("delivers the thread root that was posted before the plugin started", async () => {
    hs.add(LEAD, { msgtype: "m.text", body: "the brief", "m.mentions": { user_ids: [SLOT] } }, ROOT);
    await boot();
    await until(() => notes.length === 1);
    expect(notes[0].content).toBe("the brief");
  });

  it("drops: unlisted senders, no mention, other threads, own events, edits", async () => {
    await boot();
    await until(() => hs.syncQueries.length >= 2);
    hs.add("@stranger:test", thread({ body: "evil" }));
    hs.add(LEAD, thread({ body: "no mention" }, []));
    hs.add(LEAD, thread({ body: "other", "m.relates_to": { rel_type: "m.thread", event_id: "$other" } }));
    hs.add(LEAD, { msgtype: "m.text", body: "not in a thread", "m.mentions": { user_ids: [SLOT] } });
    hs.add(SLOT, thread({ body: "mine" }));
    hs.add(LEAD, thread({ "m.relates_to": { rel_type: "m.replace", event_id: "$m1" } }));
    hs.add(SUPER, thread({ body: "ok" }), "$ok");
    await until(() => notes.length === 1);
    expect(notes.map((n) => n.meta.event_id)).toEqual(["$ok"]);
  });

  it("keeps a wake budget per sender", async () => {
    await boot();
    await until(() => hs.syncQueries.length >= 2);
    for (let i = 1; i <= 4; i++) hs.add(LEAD, thread({ body: `l${i}` }), `$l${i}`);
    hs.add(SUPER, thread({ body: "s1" }), "$s1");
    await until(() => notes.length === 3);
    expect(notes.map((n) => n.meta.event_id)).toEqual(["$l1", "$l2", "$s1"]);
  });

  it("matrix_send posts into the thread with explicit mentions, replying to the latest message", async () => {
    await boot();
    await until(() => hs.syncQueries.length >= 2);
    hs.add(LEAD, thread({ body: "q" }), "$q");
    await until(() => notes.length === 1);
    const r: any = await client.callTool({ name: "matrix_send", arguments: { text: "done", mentions: [LEAD] } });
    expect(r.content[0].text).toBe("sent $e1");
    expect(hs.sent).toEqual([{
      msgtype: "m.text", body: "done", "m.mentions": { user_ids: [LEAD] },
      "m.relates_to": { rel_type: "m.thread", event_id: ROOT, is_falling_back: true, "m.in_reply_to": { event_id: "$q" } },
    }]);
    const empty: any = await client.callTool({ name: "matrix_send", arguments: { text: "fyi", mentions: [] } });
    expect(hs.sent[1]["m.mentions"]).toEqual({ user_ids: [] });
    expect(hs.sent[1]["m.relates_to"]["m.in_reply_to"]).toEqual({ event_id: "$e1" });
    expect(empty.isError).toBeUndefined();
  });

  it("matrix_send refuses a missing or malformed mentions list", async () => {
    await boot();
    const a: any = await client.callTool({ name: "matrix_send", arguments: { text: "x" } });
    const b: any = await client.callTool({ name: "matrix_send", arguments: { text: "x", mentions: ["lead"] } });
    expect([a.isError, b.isError]).toEqual([true, true]);
    expect(hs.sent).toEqual([]);
  });

  it("matrix_read returns the thread oldest first, from listed senders and itself only", async () => {
    hs.add(LEAD, { msgtype: "m.text", body: "root", "m.mentions": { user_ids: [] } }, ROOT);
    hs.add(LEAD, thread({ body: "one" }, [SLOT]), "$a");
    hs.add("@stranger:test", thread({ body: "evil" }), "$b");
    hs.add(SLOT, thread({ body: "two" }, [LEAD]), "$c");
    await boot();
    const r: any = await client.callTool({ name: "matrix_read", arguments: { limit: 10 } });
    expect(r.content[0].text).toBe([
      `1970-01-01T00:00:01.000Z ${LEAD} ${ROOT} mentions=[]\nroot`,
      `1970-01-01T00:00:01.001Z ${LEAD} $a mentions=[${SLOT}]\none`,
      `1970-01-01T00:00:01.003Z ${SLOT} $c mentions=[${LEAD}]\ntwo`,
    ].join("\n\n"));
  });

  it("retries a failing sync and stops on a refused token", async () => {
    hs.failSyncWith = 500;
    await boot();
    await until(() => hs.syncQueries.length >= 3);
    hs.failSyncWith = null;
    await until(() => hs.syncQueries.length >= 5);
    hs.add(LEAD, thread({ body: "back" }), "$back");
    await until(() => notes.length === 1);
    ac.abort(); await running;

    const bad = new WorkerChannel(cfg({ accessToken: "wrong" }), { log: () => {} });
    await bad.run(new AbortController().signal); // returns by itself
  });
});

describe("pieces", () => {
  it("WakeBudget is a sliding window per sender", () => {
    let t = 0;
    const b = new WakeBudget(2, 100, () => t);
    expect([b.take("a"), b.take("a"), b.take("a"), b.take("b")]).toEqual([true, true, false, true]);
    t = 101;
    expect(b.take("a")).toBe(true);
  });

  it("parses the example config and rejects bad ones", () => {
    const ok = parseChannelConfig(JSON.stringify({ homeserver: "https://h.example/", user_id: SLOT, access_token: "t", room_id: ROOM, thread_root: ROOT, allowed_senders: [LEAD] }));
    expect(ok).toEqual({ homeserver: "https://h.example", userId: SLOT, accessToken: "t", roomId: ROOM, threadRoot: ROOT, allowedSenders: [LEAD], wakeBudget: { max: 5, windowSeconds: 600 } });
    expect(() => parseChannelConfig("{}")).toThrow(/homeserver/);
    expect(() => parseChannelConfig(JSON.stringify({ homeserver: "https://h", user_id: SLOT, access_token: "t", room_id: ROOM, thread_root: ROOT, allowed_senders: [] }))).toThrow(/allowed_senders/);
  });
});
