import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WakeBudget } from "../../src/channel/budget.js";
import { parseChannelConfig, type ChannelConfig } from "../../src/channel/config.js";
import { MatrixTools } from "../../src/channel/server.js";
import { FakeHomeserver } from "./fake-homeserver.js";

const ROOM = "!room:test", SLOT = "@w1:test", LEAD = "@lead:test", SUPER = "@super:test", ROOT = "$root";
const thread = (extra: Record<string, any> = {}, to: string[] = [SLOT]) => ({
  msgtype: "m.text", body: "hi", "m.mentions": { user_ids: to },
  "m.relates_to": { rel_type: "m.thread", event_id: ROOT }, ...extra,
});

let hs: FakeHomeserver;
let client: Client;

function cfg(over: Partial<ChannelConfig> = {}): ChannelConfig {
  return { homeserver: hs.url, userId: SLOT, accessToken: "tok", roomId: ROOM, threadRoot: ROOT, allowedSenders: [LEAD, SUPER], wakeBudget: { max: 2, windowSeconds: 600 }, ...over };
}

async function boot() {
  const tools = new MatrixTools(cfg());
  client = new Client({ name: "fake", version: "0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([tools.server.connect(a), client.connect(b)]);
}

beforeEach(async () => { hs = new FakeHomeserver(ROOM, "tok"); await hs.start(); });
afterEach(async () => { await client.close(); await hs.stop(); });

describe("matrix tools", () => {
  it("is a plain tool server: no channel capability, both tools", async () => {
    await boot();
    expect(client.getServerCapabilities()?.experimental).toBeUndefined();
    expect(client.getInstructions()).toContain("matrix_send");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["matrix_send", "matrix_read"]);
  });

  it("matrix_send posts into the thread with explicit mentions", async () => {
    await boot();
    const r: any = await client.callTool({ name: "matrix_send", arguments: { text: "done", mentions: [LEAD] } });
    expect(r.content[0].text).toBe("sent $e1");
    expect(hs.sent).toEqual([{
      msgtype: "m.text", body: "done", "m.mentions": { user_ids: [LEAD] },
      "m.relates_to": { rel_type: "m.thread", event_id: ROOT, is_falling_back: true, "m.in_reply_to": { event_id: ROOT } },
    }]);
    const empty: any = await client.callTool({ name: "matrix_send", arguments: { text: "fyi", mentions: [] } });
    expect(hs.sent[1]["m.mentions"]).toEqual({ user_ids: [] });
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
});

describe("pieces", () => {
  it("WakeBudget is a sliding window per sender", () => {
    let t = 0;
    const b = new WakeBudget(2, 100, () => t);
    expect([b.take("a"), b.take("a"), b.take("a"), b.take("b")]).toEqual([true, true, false, true]);
    t = 101;
    expect(b.take("a")).toBe(true);
  });

  it("parses the config and rejects bad ones", () => {
    const ok = parseChannelConfig(JSON.stringify({ homeserver: "https://h.example/", user_id: SLOT, access_token: "t", room_id: ROOM, thread_root: ROOT, allowed_senders: [LEAD] }));
    expect(ok).toEqual({ homeserver: "https://h.example", userId: SLOT, accessToken: "t", roomId: ROOM, threadRoot: ROOT, allowedSenders: [LEAD], wakeBudget: { max: 5, windowSeconds: 600 } });
    expect(() => parseChannelConfig("{}")).toThrow(/homeserver/);
    expect(() => parseChannelConfig(JSON.stringify({ homeserver: "https://h", user_id: SLOT, access_token: "t", room_id: ROOM, thread_root: ROOT, allowed_senders: [] }))).toThrow(/allowed_senders/);
  });
});
