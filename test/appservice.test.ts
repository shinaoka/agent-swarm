import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { leadUserId, parseProject } from "../src/config.js";
import { AppserviceMatrix, MatrixError } from "../src/matrix/appservice.js";
import { makeMatrix } from "../src/matrix/factory.js";
import { KoushiCli } from "../src/matrix/koushi.js";
import { WakeFilter, agentKind, namespaceRegexes } from "../src/matrix/wake.js";
import { FakeGh, faux, makeConfigDir, router, tmp } from "./helpers.js";

const ME = "@superagent:x";
const OWNER = "@owner:x";
const HS = "hs-secret";
const AS = "as-secret";

interface Call { method: string; url: URL; auth: string | null; body: any }

/** A fake homeserver for the client API: records every call, answers from a queue (default 200 with an event id). */
function fakeServer(answers: Array<{ status: number; json: any }> = []) {
  const calls: Call[] = [];
  const f = (async (input: any, init: any) => {
    const url = new URL(String(input));
    calls.push({ method: init.method, url, auth: init.headers.authorization ?? null, body: init.body ? JSON.parse(init.body) : undefined });
    const a = answers.shift() ?? { status: 200, json: { event_id: "$new", room_id: "!new:x" } };
    return new Response(JSON.stringify(a.json), { status: a.status });
  }) as typeof fetch;
  return { calls, fetch: f };
}

let open: AppserviceMatrix[] = [];
afterEach(async () => { await Promise.all(open.map((m) => m.stop())); open = []; });

function make(o: { stateDir?: string; fetch?: typeof fetch; clock?: () => Date; budget?: { max: number; windowMs: number }; reportsIn?: string } = {}) {
  const t = { now: 1_000 };
  const clock = o.clock ?? (() => new Date(t.now));
  const m = new AppserviceMatrix({
    homeserverUrl: "http://hs.test", userId: ME, asToken: AS, hsToken: HS, ownerId: OWNER, namespaces: [ME.replace(/\./g, "\\."), namespaceRegexes("x").workers],
    listen: { host: "127.0.0.1", port: 0 }, stateDir: o.stateDir ?? tmp(), clock, fetch: o.fetch ?? fakeServer().fetch, sleep: async () => {}, log: () => {}, ...(o.reportsIn ? { reportsIn: o.reportsIn } : {}),
    filter: new WakeFilter({ role: "superagent", selfId: ME, ownerId: OWNER, budget: o.budget, clock }),
  });
  open.push(m);
  return { m, t };
}

const msg = (id: string, sender: string, mentions: string[] | undefined, extra: any = {}) => ({
  type: "m.room.message", event_id: id, room_id: "!sir:x", sender, origin_server_ts: 500,
  content: { msgtype: "m.text", body: `body ${id}`, ...(mentions ? { "m.mentions": { user_ids: mentions } } : {}), ...extra },
});

async function push(m: AppserviceMatrix, txn: string, events: any[], token: string | null = HS) {
  return fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/transactions/${txn}`, {
    method: "PUT", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ events }),
  });
}

describe("the appservice's HTTP side", () => {
  it("attaches the HTML form to a message with Markdown (a table) and leaves a plain one plain", async () => {
    const s = fakeServer();
    const { m } = make({ fetch: s.fetch });
    await m.start();
    await m.send({ roomId: "!sir:x", body: "| slot | what |\n| --- | --- |\n| w1 | a |", mentions: [] });
    await m.send({ roomId: "!sir:x", body: "plain", mentions: [] });
    const bodies = s.calls.filter((c) => c.method === "PUT").map((c) => c.body as any);
    expect(bodies[0].format).toBe("org.matrix.custom.html");
    expect(bodies[0].formatted_body).toContain("<table>");
    expect(bodies[1].format).toBeUndefined();
    expect(bodies[1].formatted_body).toBeUndefined();
  });

  it("checks the hs_token: none is 401, a wrong one 403, the header and the query form both pass", async () => {
    const { m } = make();
    await m.start();
    expect((await push(m, "t1", [], null)).status).toBe(401);
    expect((await push(m, "t1", [], "wrong")).status).toBe(403);
    expect((await push(m, "t1", [])).status).toBe(200);
    const q = await fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/transactions/t2?access_token=${HS}`, { method: "PUT", body: JSON.stringify({ events: [] }) });
    expect(q.status).toBe(200);
    expect(await q.json()).toEqual({});
  });

  it("answers the user query for its namespace only, has no room aliases, answers a ping", async () => {
    const { m } = make();
    await m.start();
    const get = (p: string) => fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/${p}`, { headers: { authorization: `Bearer ${HS}` } });
    expect((await get(`users/${encodeURIComponent("@mac1-w2:x")}`)).status).toBe(200);
    expect((await get(`users/${encodeURIComponent(ME)}`)).status).toBe(200);
    expect((await get(`users/${encodeURIComponent("@lead-a:x")}`)).status).toBe(404); // a lead's own registration owns that
    expect((await get(`users/${encodeURIComponent("@someone:x")}`)).status).toBe(404);
    expect((await get("rooms/%23a%3Ax")).status).toBe(404);
    const ping = await fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/ping`, { method: "POST", headers: { authorization: `Bearer ${HS}` }, body: "{}" });
    expect(ping.status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${m.port}/elsewhere`)).status).toBe(404);
  });

  it("rejects a transaction that is not JSON or has no events", async () => {
    const { m } = make();
    await m.start();
    const put = (b: string) => fetch(`http://127.0.0.1:${m.port}/_matrix/app/v1/transactions/t`, { method: "PUT", headers: { authorization: `Bearer ${HS}` }, body: b });
    expect((await put("nope")).status).toBe(400);
    expect((await put("{}")).status).toBe(400);
  });
});

describe("mentions in, from m.mentions only", () => {
  it("keeps a mention from the owner with its thread root and push time, and nothing else", async () => {
    const { m, t } = make();
    await m.start();
    t.now = 9_000;
    await push(m, "t1", [
      msg("$a", OWNER, [ME], { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } }),
      msg("$b", OWNER, ["@lead-a:x"]),                        // mentions someone else
      msg("$c", OWNER, undefined),                              // no m.mentions at all
      msg("$d", OWNER, [], { "m.relates_to": { "m.in_reply_to": { event_id: "$a" } } }), // a reply is not a mention
      { ...msg("$e", OWNER, [ME]), content: { ...msg("$e", OWNER, [ME]).content, "m.relates_to": { rel_type: "m.replace", event_id: "$a" } } }, // an edit
      msg("$f", ME, [ME]),                                      // its own message
      { type: "m.room.topic", event_id: "$g", room_id: "!sir:x", sender: OWNER, content: { topic: ME } },
    ]);
    const r = await m.waitForMentions(undefined, 0);
    expect(r.mentions).toEqual([{ cursor: "1", roomId: "!sir:x", eventId: "$a", senderId: OWNER, timestampMs: 500, threadRoot: "$root", kind: "mention", receivedMs: 9_000 }]);
    expect(r.cursor).toBe("1");
    expect(await m.getMessage("!sir:x", "$a")).toEqual({ eventId: "$a", roomId: "!sir:x", senderId: OWNER, timestampMs: 500, body: "body $a", threadRoot: "$root" });
  });

  it("wakes the superagent by program rule for a lead's top-level report to the owner, with no mention of the superagent", async () => {
    const { m } = make({ reportsIn: "!sir:x" });
    await m.start();
    const lead = "@lead-a:x";
    await push(m, "t1", [
      msg("$rep", lead, [OWNER]),                                                              // a report to the owner: delivered
      msg("$thr", lead, [OWNER], { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } }), // a reply in the thread: not a report
      msg("$none", lead, undefined),                                                           // no owner mention: not delivered
      msg("$w", "@mac1-w1:x", [OWNER]),                                                        // a worker's message: not delivered
      msg("$self", ME, [OWNER]),                                                               // its own message
    ]);
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => [x.eventId, x.kind])).toEqual([["$rep", "report"]]);
  });

  it("applies the sender list and the wake budget before storing anything", async () => {
    const { m, t } = make({ budget: { max: 2, windowMs: 60_000 } });
    await m.start();
    const lead = "@lead-a:x";
    await push(m, "t1", [
      msg("$1", lead, [ME]), msg("$2", lead, [ME]), msg("$3", lead, [ME]),   // third is over budget
      msg("$4", "@stranger:x", [ME]), msg("$5", "@lead-a:elsewhere.test", [ME]), // not on the list; another server
      msg("$6", "@mac1-w1:x", [ME]),                                           // a worker does not wake the superagent
      msg("$7", OWNER, [ME]), msg("$8", OWNER, [ME]), msg("$9", OWNER, [ME]),  // the owner is never counted
    ]);
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => x.eventId)).toEqual(["$1", "$2", "$7", "$8", "$9"]);
    t.now += 61_000;
    await push(m, "t2", [msg("$10", lead, [ME])]); // the window has passed
    expect((await m.waitForMentions("5", 0)).mentions.map((x) => x.eventId)).toEqual(["$10"]);
  });

  it("handles a transaction id once, and an event id once even under a new transaction id", async () => {
    const { m } = make();
    await m.start();
    await push(m, "t1", [msg("$a", OWNER, [ME])]);
    await push(m, "t1", [msg("$a", OWNER, [ME]), msg("$late", OWNER, [ME])]); // the same id: nothing is looked at again
    await push(m, "t2", [msg("$a", OWNER, [ME])]);                            // a cut-short transaction sent again under another id
    expect((await m.waitForMentions(undefined, 0)).mentions.map((x) => x.eventId)).toEqual(["$a"]);
  });

  it("survives a restart: the log is read again, handled transactions are not replayed, the cursor resumes", async () => {
    const dir = tmp();
    const a = make({ stateDir: dir });
    await a.m.start();
    await push(a.m, "t1", [msg("$a", OWNER, [ME]), msg("$b", OWNER, [ME])]);
    await a.m.stop();

    const b = make({ stateDir: dir });
    await b.m.start();
    expect((await push(b.m, "t1", [msg("$a", OWNER, [ME])])).status).toBe(200); // the server sends it again: answered, not stored
    await push(b.m, "t2", [msg("$c", OWNER, [ME])]);                              // sent while the program was down
    const all = await b.m.waitForMentions(undefined, 0);
    expect(all.mentions.map((x) => [x.cursor, x.eventId])).toEqual([["1", "$a"], ["2", "$b"], ["3", "$c"]]);
    const resumed = await b.m.waitForMentions("2", 0); // the daemon's persisted cursor
    expect(resumed.mentions.map((x) => x.eventId)).toEqual(["$c"]);
    expect(resumed.cursor).toBe("3");
    expect(await b.m.getMessage("!sir:x", "$b")).toMatchObject({ body: "body $b" });
  });

  it("drops a torn last line of the log and keeps the rest", async () => {
    const dir = tmp();
    const a = make({ stateDir: dir });
    await a.m.start();
    await push(a.m, "t1", [msg("$a", OWNER, [ME])]);
    await a.m.stop();
    const file = join(dir, "appservice", "@superagent_x.jsonl");
    const { appendFileSync } = await import("node:fs");
    appendFileSync(file, '{"t":"m","seq":2,"roomId":"!sir');
    const b = make({ stateDir: dir });
    expect((await b.m.waitForMentions(undefined, 0)).mentions.map((x) => x.eventId)).toEqual(["$a"]);
    expect(readFileSync(file, "utf8").endsWith("\n")).toBe(true);
  });

  it("a long poll returns as soon as a mention is pushed, and returns empty on timeout or abort", async () => {
    const { m } = make();
    await m.start();
    const waiting = m.waitForMentions("0", 5_000);
    await push(m, "t1", [msg("$a", OWNER, [ME])]);
    expect((await waiting).mentions.map((x) => x.eventId)).toEqual(["$a"]);
    expect(await m.waitForMentions("1", 10)).toEqual({ mentions: [], cursor: "1" });
    const ac = new AbortController();
    const aborted = m.waitForMentions("1", 5_000, ac.signal);
    ac.abort();
    expect((await aborted).mentions).toEqual([]);
  });

  it("joins a room it is invited to by the owner, and ignores an invite from a stranger", async () => {
    const srv = fakeServer();
    const { m } = make({ fetch: srv.fetch });
    await m.start();
    const invite = (id: string, sender: string) => ({ type: "m.room.member", event_id: id, room_id: `!${id}:x`, sender, state_key: ME, content: { membership: "invite" } });
    await push(m, "t1", [invite("r1", OWNER), invite("r2", "@stranger:x")]);
    expect(srv.calls.map((c) => [c.method, c.url.pathname, c.url.searchParams.get("user_id"), c.auth])).toEqual([["POST", "/_matrix/client/v3/rooms/!r1%3Ax/join", ME, `Bearer ${AS}`]]);
  });
});

describe("sending", () => {
  it("sets m.mentions explicitly, as the as_token with user_id, in a thread without inferring from the reply", async () => {
    const srv = fakeServer();
    const { m } = make({ fetch: srv.fetch });
    const r = await m.send({ roomId: "!sir:x", threadRoot: "$root", body: "hello", mentions: [OWNER] });
    expect(r).toEqual({ eventId: "$new" });
    const c = srv.calls[0];
    expect([c.method, c.auth, c.url.searchParams.get("user_id")]).toEqual(["PUT", `Bearer ${AS}`, ME]);
    expect(c.url.pathname).toMatch(/^\/_matrix\/client\/v3\/rooms\/!sir%3Ax\/send\/m\.room\.message\/[0-9a-f-]{36}$/);
    expect(c.body).toEqual({
      msgtype: "m.text", body: `${OWNER} hello`, "m.mentions": { user_ids: [OWNER] },
      "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$root" } },
    });
    await m.send({ roomId: "!sir:x", body: "no one", mentions: [] });
    expect(srv.calls[1].body).toEqual({ msgtype: "m.text", body: "no one", "m.mentions": { user_ids: [] } }); // stated, empty
  });

  it("retries a thread send whose root is itself a relation, following it to the thread root (#219)", async () => {
    const srv = fakeServer([
      { status: 400, json: { errcode: "M_UNKNOWN", error: "Cannot start threads from an event with a relation." } },
      { status: 200, json: { event_id: "$reply", type: "m.room.message", sender: "@w:x", content: { msgtype: "m.text", body: "report", "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true, "m.in_reply_to": { event_id: "$root" } } } } },
      { status: 200, json: { event_id: "$root", type: "m.room.message", sender: "@s:x", content: { msgtype: "m.text", body: "brief" } } },
      { status: 200, json: { event_id: "$new2" } },
    ]);
    const { m } = make({ fetch: srv.fetch });
    const r = await m.send({ roomId: "!sir:x", threadRoot: "$reply", body: "hello", mentions: [] });
    expect(r).toEqual({ eventId: "$new2" });
    const puts = srv.calls.filter((c) => c.method === "PUT");
    expect(puts.length).toBe(2);
    expect((puts[1].body as any)["m.relates_to"].event_id).toBe("$root");
    expect(srv.calls.some((c) => c.method === "GET" && c.url.pathname.includes("/event/"))).toBe(true);
  });

  it("sends as another user of its namespace and refuses anyone outside it", async () => {
    const srv = fakeServer();
    const { m } = make({ fetch: srv.fetch });
    await m.send({ roomId: "!w:x", body: "hi", mentions: [], sender: "@mac1-w1:x" });
    expect(srv.calls[0].url.searchParams.get("user_id")).toBe("@mac1-w1:x");
    await expect(m.send({ roomId: "!w:x", body: "hi", mentions: [], sender: OWNER })).rejects.toThrow("not in the namespace");
    expect(srv.calls).toHaveLength(1);
  });

  it("retries a rate limit with the same transaction id; other errors are not retried", async () => {
    const srv = fakeServer([{ status: 429, json: { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 10 } }, { status: 200, json: { event_id: "$ok" } }]);
    const { m } = make({ fetch: srv.fetch });
    expect(await m.send({ roomId: "!r:x", body: "x", mentions: [] })).toEqual({ eventId: "$ok" });
    expect(srv.calls).toHaveLength(2);
    expect(srv.calls[1].url.pathname).toBe(srv.calls[0].url.pathname);
    const bad = fakeServer([{ status: 403, json: { errcode: "M_FORBIDDEN", error: "not in room" } }]);
    const b = make({ fetch: bad.fetch }).m;
    await expect(b.send({ roomId: "!r:x", body: "x", mentions: [] })).rejects.toMatchObject({ status: 403, errcode: "M_FORBIDDEN" });
    expect(bad.calls).toHaveLength(1);
    expect(MatrixError).toBeDefined();
  });

  it("creates rooms without encryption and without federation", async () => {
    const srv = fakeServer();
    const { m } = make({ fetch: srv.fetch });
    expect(await m.createRoom({ name: "sir", invite: [OWNER] })).toBe("!new:x");
    expect(srv.calls[0].body).toEqual({ name: "sir", preset: "private_chat", invite: [OWNER], creation_content: { "m.federate": false } });
    expect(JSON.stringify(srv.calls[0].body)).not.toContain("encryption");
  });

  it("registers a slot account without a password and accepts one that exists", async () => {
    const srv = fakeServer([{ status: 200, json: {} }, { status: 400, json: { errcode: "M_USER_IN_USE" } }]);
    const { m } = make({ fetch: srv.fetch });
    await m.registerUser("@mac1-w3:x");
    await m.registerUser("@mac1-w3:x");
    expect(srv.calls[0].body).toEqual({ type: "m.login.application_service", username: "mac1-w3" });
    await expect(m.registerUser("@lead-a:x")).rejects.toThrow("not in the namespace");
  });

  it("reads a message it did not receive, and a thread, from the server", async () => {
    const srv = fakeServer([
      { status: 200, json: { event_id: "$old", sender: "@o:x", origin_server_ts: 7, content: { body: "old", "m.relates_to": { rel_type: "m.thread", event_id: "$r" } } } },
      // readThread asks for the root first, then the relations
      { status: 200, json: { event_id: "$r", sender: "@o:x", origin_server_ts: 1, content: { body: "root" } } },
      { status: 200, json: { chunk: [{ event_id: "$2", sender: "@o:x", origin_server_ts: 3, content: { body: "two" } }, { event_id: "$1", sender: "@o:x", origin_server_ts: 2, content: { body: "one" } }] } },
    ]);
    const { m } = make({ fetch: srv.fetch });
    expect(await m.getMessage("!r:x", "$old")).toEqual({ eventId: "$old", roomId: "!r:x", senderId: "@o:x", timestampMs: 7, body: "old", threadRoot: "$r" });
    expect((await m.readThread("!r:x", "$r", 10)).map((x) => [x.eventId, x.body])).toEqual([["$r", "root"], ["$1", "one"], ["$2", "two"]]);
  });
});

describe("who may wake whom", () => {
  it("knows the namespace", () => {
    expect(["@superagent:x", "@lead-koushi:x", "@mac1-w2:x", "@lead-a-w1:x", "@owner:x", "bad"].map(agentKind)).toEqual(["superagent", "lead", "worker", "worker", "other", "other"]);
  });

  it("lets a lead hear its own workers in its work room only", () => {
    const f = new WakeFilter({ role: "lead", selfId: "@lead-a:x", ownerId: OWNER, workRooms: ["!work:x"], askers: ["@friend:x"] });
    expect(f.check("@mac1-w1:x", "!work:x")).toEqual({ ok: true });
    expect(f.check("@mac1-w1:x", "!sir:x")).toMatchObject({ ok: false });
    expect(f.check("@superagent:x", "!sir:x")).toEqual({ ok: true });
    expect(f.check("@lead-b:x", "!sir:x")).toEqual({ ok: true });
    expect(f.check("@friend:x", "!sir:x")).toEqual({ ok: true });
    expect(f.check("@other:x", "!sir:x")).toMatchObject({ ok: false });
  });
});

describe("the Matrix port is chosen by configuration", () => {
  const base = `name = "p"
[models]
superagent = "faux/m"
[matrix]
owner = "@owner:x"
owner_room = "!owner:x"
`;
  const asKeys = 'backend = "appservice"\n';
  const asTable = `[matrix.appservice]
homeserver_url = "http://127.0.0.1:8008/"
user_id = "@superagent:x"
listen = "127.0.0.1:9011"
`;
  const withAs = base.replace("[matrix]\n", `[matrix]\n${asKeys}`) + asTable;

  it("parses both backends; the Koushi one needs an account, the appservice its user id", () => {
    expect(parseProject(base.replace("[matrix]\n", '[matrix]\naccount_id = "A"\n')).matrix).toMatchObject({ backend: "koushi", accountId: "A" });
    expect(() => parseProject(base)).toThrow("matrix.account_id");
    const p = parseProject(withAs).matrix;
    expect(p).toMatchObject({ backend: "appservice", accountId: "@superagent:x" });
    expect(p.appservice).toEqual({ homeserverUrl: "http://127.0.0.1:8008", userId: "@superagent:x", listen: { host: "127.0.0.1", port: 9011 }, asTokenEnv: "AS_TOKEN", hsTokenEnv: "HS_TOKEN", wake: { max: 20, windowMinutes: 10 } });
    expect(() => parseProject(base.replace("[matrix]\n", '[matrix]\nbackend = "appservice"\n'))).toThrow("[matrix.appservice]");
    expect(() => parseProject(base.replace("[matrix]\n", '[matrix]\naccount_id = "A"\nbackend = "irc"\n'))).toThrow("matrix.backend");
  });

  it("Koushi stays the default and the flag overrides the file", () => {
    const koushi = parseProject(base.replace("[matrix]\n", '[matrix]\naccount_id = "A"\n'));
    expect(makeMatrix({ project: koushi, stateDir: tmp() })).toBeInstanceOf(KoushiCli);
    const asp = parseProject(withAs);
    const env = { AS_TOKEN: "a", HS_TOKEN: "h" };
    expect(makeMatrix({ project: asp, stateDir: tmp(), env })).toBeInstanceOf(AppserviceMatrix);
    expect(makeMatrix({ project: asp, stateDir: tmp(), env, override: "koushi" })).toBeInstanceOf(KoushiCli);
    expect(() => makeMatrix({ project: asp, stateDir: tmp(), env: {} })).toThrow("AS_TOKEN is not set");
  });

  it("gives each registration its own namespace: the superagent's has the workers, a lead's only itself", () => {
    const asp = parseProject(withAs);
    const env = { AS_TOKEN: "a", HS_TOKEN: "h" };
    const sa = makeMatrix({ project: asp, stateDir: tmp(), env }) as AppserviceMatrix;
    expect([sa.inNamespace("@superagent:x"), sa.inNamespace("@mac1-w1:x"), sa.inNamespace("@lead-a:x")]).toEqual([true, true, false]);
    const lead = { id: "lead-a", name: "lead-a", repos: [], upstream: [], model: "m", askers: [], listen: "127.0.0.1:9011" };
    expect(leadUserId(asp, lead)).toBe("@lead-a:x");
    const l = makeMatrix({ project: asp, stateDir: tmp(), env, lead }) as AppserviceMatrix;
    expect([l.inNamespace("@lead-a:x"), l.inNamespace("@lead-ab:x"), l.inNamespace("@mac1-w1:x"), l.inNamespace("@superagent:x")]).toEqual([true, false, false, false]);
  });
});

describe("the time from a pushed mention to the run it wakes", () => {
  it("is in the run log", async () => {
    const f = faux();
    const t = { now: 100_000 };
    const clock = () => new Date(t.now);
    const matrix = new AppserviceMatrix({
      homeserverUrl: "http://hs.test", userId: ME, asToken: AS, hsToken: HS, namespaces: [ME], listen: { host: "127.0.0.1", port: 0 }, stateDir: tmp(), clock, log: () => {},
      fetch: fakeServer().fetch, filter: new WakeFilter({ role: "superagent", selfId: ME, ownerId: OWNER, clock }),
    });
    open.push(matrix);
    await matrix.start();
    const memoryDir = tmp();
    const d = new Daemon({
      configDir: makeConfigDir(), memoryDir, stateDir: tmp(), matrix, gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }),
      packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, clock,
    });
    router(f, { parent: [f.call("matrix_send", { room: "owner", body: "ack", mentions: [] }), f.call("task_plan", { instruction: "$m1", answered_only: true }), f.say("ok")] });
    await push(matrix, "t1", [{ ...msg("$m1", OWNER, [ME]), room_id: "!owner:x" }]);
    t.now += 250;
    for (const m of (await matrix.waitForMentions(undefined, 0)).mentions) await d.handleMention(m);
    await d.lanes.idle();
    const { readdirSync } = await import("node:fs");
    const day = readdirSync(join(memoryDir, "log"))[0];
    const log = readFileSync(join(memoryDir, "log", day, readdirSync(join(memoryDir, "log", day))[0]), "utf8");
    expect(log).toContain("mention-to-run: 250 ms");
    f.reg.unregister();
  });
});
