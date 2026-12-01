import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { LeadDaemon } from "../src/lead.js";
import { AppserviceMatrix } from "../src/matrix/appservice.js";
import { WakeFilter, namespaceRegexes } from "../src/matrix/wake.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const OWNER = "@owner:x", ME = "@lead-a:x", SA = "@superagent:x", DM = "!dm:x";

// ---- the transport: a DM is a room of exactly two joined members ------------------------------------

function server(rooms: Record<string, string[]>) {
  const calls: string[] = [];
  const f = (async (input: any, init: any) => {
    const url = new URL(String(input));
    calls.push(`${init.method} ${decodeURIComponent(url.pathname)}`);
    const m = /rooms\/([^/]+)\/joined_members/.exec(url.pathname);
    if (m) return new Response(JSON.stringify({ joined: Object.fromEntries((rooms[decodeURIComponent(m[1])] ?? []).map((u) => [u, {}])) }), { status: 200 });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return { calls, fetch: f };
}

let open: AppserviceMatrix[] = [];
afterEach(async () => { await Promise.all(open.map((m) => m.stop())); open = []; });

async function boot(rooms: Record<string, string[]>) {
  const s = server(rooms);
  const logs: string[] = [];
  const m = new AppserviceMatrix({
    homeserverUrl: "http://hs.test", userId: ME, asToken: "as", hsToken: "hs", namespaces: ["@lead-a:x"], listen: { host: "127.0.0.1", port: 0 }, stateDir: tmp(),
    fetch: s.fetch, sleep: async () => {}, log: (l) => logs.push(l), ownerId: OWNER,
    filter: new WakeFilter({ role: "lead", selfId: ME, ownerId: OWNER }),
  });
  open.push(m);
  await m.start();
  const push = (txn: string, events: any[]) => fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/transactions/${txn}`, { method: "PUT", headers: { authorization: "Bearer hs" }, body: JSON.stringify({ events }) });
  return { m, s, logs, push };
}
const msg = (id: string, sender: string, room: string, mentions: string[] = []) => ({ type: "m.room.message", event_id: id, room_id: room, sender, origin_server_ts: 5, content: { msgtype: "m.text", body: `b ${id}`, "m.mentions": { user_ids: mentions } } });
const invite = (room: string, sender: string, direct: boolean) => ({ type: "m.room.member", state_key: ME, room_id: room, sender, content: { membership: "invite", ...(direct ? { is_direct: true } : {}) } });

describe("a DM at the transport", () => {
  it("every owner message in a room of exactly the owner and this agent is a dm, mention or not; the flag is not consulted", async () => {
    const { m, push } = await boot({ [DM]: [OWNER, ME] });
    await push("t1", [msg("$a", OWNER, DM), msg("$b", OWNER, DM, [ME])]);
    const r = await m.waitForMentions(undefined, 0);
    expect(r.mentions.map((x) => [x.eventId, x.kind, x.roomId])).toEqual([["$a", "dm", DM], ["$b", "dm", DM]]);
  });

  it("a room with a third member is not a DM: no mention, no wake; a mention is an ordinary one", async () => {
    const { m, push } = await boot({ "!sir:x": [OWNER, ME, SA] });
    await push("t1", [msg("$a", OWNER, "!sir:x"), msg("$b", OWNER, "!sir:x", [ME])]);
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => [x.eventId, x.kind])).toEqual([["$b", "mention"]]);
  });

  it("a colleague in a room of two is heard without a mention (a dm), and a stranger there is dropped", async () => {
    const { m, push, logs } = await boot({ "!a2a:x": [SA, ME], "!str:x": ["@stranger:x", ME] });
    await push("t1", [msg("$a", SA, "!a2a:x"), msg("$b", "@stranger:x", "!str:x")]);
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => [x.eventId, x.kind])).toEqual([["$a", "dm"]]);
    expect(logs.join("\n")).toMatch(/dropped \$b from @stranger:x: not on the list/);
  });

  it("the members are asked once per room, and again after a member event of that room", async () => {
    const rooms: Record<string, string[]> = { [DM]: [OWNER, ME] };
    const { m, s, push } = await boot(rooms);
    await push("t1", [msg("$a", OWNER, DM)]);
    await push("t2", [msg("$b", OWNER, DM)]);
    expect(s.calls.filter((c) => c.includes("joined_members"))).toHaveLength(1);
    rooms[DM] = [OWNER, ME, SA];
    await push("t3", [{ type: "m.room.member", state_key: SA, room_id: DM, sender: SA, content: { membership: "join" } }, msg("$c", OWNER, DM)]);
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => x.eventId)).toEqual(["$a", "$b"]); // $c: three members, no mention
  });

  it("accepts a DM invite from the owner; refuses one from anyone else (a lead, the superagent, a stranger); other invites keep the old rule", async () => {
    const { s, push, logs } = await boot({});
    await push("t1", [invite("!d1:x", OWNER, true), invite("!d2:x", "@lead-b:x", true), invite("!d3:x", SA, true), invite("!d4:x", "@stranger:x", true), invite("!w:x", SA, false)]);
    expect(s.calls.filter((c) => c.endsWith("/join"))).toEqual(["POST /_matrix/client/v3/rooms/!d1:x/join", "POST /_matrix/client/v3/rooms/!w:x/join"]);
    expect(logs.filter((l) => /ignored a DM invite/.test(l)).map((l) => l.match(/to (\S+) from (\S+): only/)!.slice(1))).toEqual([["!d2:x", "@lead-b:x"], ["!d3:x", "@superagent:x"], ["!d4:x", "@stranger:x"]]);
  });
});

// ---- the programs ---------------------------------------------------------------------------------

const LEAD_TOML = `name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["${SA}"]\n`;
const configWithLead = () => { const dir = makeConfigDir(); mkdirSync(join(dir, "leads")); writeFileSync(join(dir, "leads", "a.toml"), LEAD_TOML); return dir; };

describe("a lead in a DM", () => {
  const boot = (f: ReturnType<typeof faux>) => {
    const matrix = new FakeMatrix();
    const memoryDir = tmp();
    const d = new LeadDaemon({ configDir: configWithLead(), lead: "a", memoryDir, stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    return { d, matrix, memoryDir };
  };

  it("an owner message with no mention wakes it, is recorded as an owner instruction and planned in its own ledger, and is answered in the DM thread", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("task_plan", { instruction: "$dm1", title: "Look at CI", steps: [{ title: "read the failing job", done_when: { type: "owner_confirms" } }] }),
      f.call("matrix_send", { body: "Planned: reading the failing job.", mentions: [OWNER] }), f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$dm1", "please look at CI", { sender: OWNER, room: DM, dm: true }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([{ roomId: DM, threadRoot: "$dm1", body: "Planned: reading the failing job.", mentions: [] }]); // no mention in a room of two
    expect(readFileSync(join(memoryDir, "instructions.jsonl"), "utf8")).toContain('"event_id":"$dm1"');
    expect(d.ledger.steps().map((s) => [s.title, s.owner, s.state])).toEqual([["read the failing job", "lead:a", "todo"]]);
    expect(d.ledger.plans().map((p) => p.thread)).toEqual(["$dm1"]);
    // a new top-level message is a new thread; a reply in the thread is the same lane
    router(f, { parent: [f.call("matrix_send", { body: "ack", mentions: [OWNER] }), f.say("done")] });
    await d.handleMention(matrix.incoming("$dm2", "and the docs", { sender: OWNER, room: DM, dm: true, thread: "$dm1" }));
    await d.lanes.idle();
    expect(matrix.sent[1]).toMatchObject({ roomId: DM, threadRoot: "$dm1", body: "ack" });
    f.reg.unregister();
  });

  it("the superagent in a room of two wakes it without a mention, as data: no owner instruction is recorded", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("matrix_send", { body: "on it", mentions: [] }), f.say("ok")] });
    await d.handleMention(matrix.incoming("$x1", "hello from the superagent", { sender: SA, room: DM, dm: true }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.roomId, x.body])).toEqual([[DM, "on it"]]); // a reply, not a report
    expect(d.memory.instructions()).toEqual([]);
    f.reg.unregister();
  });
});

describe("the superagent in a DM", () => {
  const boot = (f: ReturnType<typeof faux>) => {
    const matrix = new FakeMatrix();
    const memoryDir = tmp();
    const d = new Daemon({ configDir: makeConfigDir(), memoryDir, stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    return { d, matrix, memoryDir };
  };

  it("takes an owner DM the same way: no mention needed, recorded as an instruction, answered in the DM (room \"owner\" is the DM), \"sir\" is the shared room", async () => {
    const f = faux();
    const { d, matrix, memoryDir } = boot(f);
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }),
      f.call("task_plan", { instruction: "$dm1", answered_only: true }),
      f.call("matrix_send", { room: "sir", body: "FYI for the leads", mentions: [] }),
      f.say("ok"),
    ] });
    await d.handleMention(matrix.incoming("$dm1", "what is stuck?", { sender: OWNER, room: DM, dm: true }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.roomId, x.threadRoot, x.body])).toEqual([[DM, undefined, "ack"], ["!owner:x", undefined, "FYI for the leads"]]);
    expect(readFileSync(join(memoryDir, "instructions.jsonl"), "utf8")).toContain('"event_id":"$dm1"');
    f.reg.unregister();
  });

  it("a model that never answers gets the program's one sentence, in the DM", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: [f.call("task_plan", { instruction: "$dm1", answered_only: true }), f.say("..."), f.say("..."), f.say("...")] });
    await d.handleMention(matrix.incoming("$dm1", "hello", { sender: OWNER, room: DM, dm: true }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => x.roomId)).toEqual([DM]);
    f.reg.unregister();
  });

  it("a lead in a room of two is heard as data (not an instruction); a stranger is dropped", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    router(f, { parent: Array.from({ length: 8 }, () => [f.call("matrix_send", { room: "owner", body: "noted", mentions: [] }), f.say("ok")]).flat() });
    await d.handleMention(matrix.incoming("$x1", "psst", { sender: "@lead-a:x", room: DM, dm: true }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.roomId, x.body])).toEqual([[DM, "noted"]]); // the reply goes to the room of two
    await d.handleMention(matrix.incoming("$l1", "Done: the CI fix merged.", { sender: "@lead-a:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent.map((x) => [x.roomId, x.threadRoot])).toEqual([["!dm:x", undefined], ["!owner:x", "$l1"]]);
    expect(d.memory.instructions()).toEqual([]);
    await d.handleMention(matrix.incoming("$s1", "hi", { sender: "@stranger:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(2); // the stranger added nothing
    f.reg.unregister();
  });
});
