import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer, IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import { Clock, ensureDir, readJsonl, sleep, systemClock } from "../util.js";
import { MatrixMessage, MatrixPort, Mention, SendRequest } from "./types.js";
import { matrixHtml } from "./html.js";
import { Verdict, agentKind } from "./wake.js";

export class MatrixError extends Error {
  constructor(readonly status: number, readonly errcode: string, detail?: string) {
    super(`matrix ${status} ${errcode}${detail ? ` (${detail})` : ""}`);
  }
}

export interface AppserviceOptions {
  /** Base URL of the homeserver, as this machine reaches it. */
  homeserverUrl: string;
  /** The agent this program runs as. */
  userId: string;
  asToken: string;
  hsToken: string;
  /** Regular expressions (whole user id) of the namespace this registration owns: what the program may send as. */
  namespaces: string[];
  listen: { host: string; port: number };
  /** Persistent state goes under `<stateDir>/appservice/`. */
  stateDir: string;
  /** The owner's Matrix id: only the owner may open a DM with this agent, and in a DM every owner message wakes it. */
  ownerId?: string;
  /** Decides, per pushed message, whether the sender may wake this agent (list and budget). */
  filter: { check(senderId: string, roomId: string): Verdict; allowed(senderId: string, roomId: string): Verdict };
  /** The owner's room. Set for the superagent: a lead's top-level report there that mentions the owner wakes it to be checked. */
  reportsIn?: string;
  clock?: Clock;
  fetch?: typeof fetch;
  /** Waits between retries of a rate-limited or failed request; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  log?: (m: string) => void;
}

interface StoredMention {
  t: "m";
  seq: number;
  roomId: string;
  eventId: string;
  senderId: string;
  ts: number;
  threadRoot: string | null;
  body: string | null;
  receivedMs: number;
  /** `dm`: the owner wrote in a room of exactly the two of us; `report`: a lead posted a result to the owner at the top level. Absent in rows from before: a mention. */
  k?: "mention" | "dm" | "report";
}

const MAX_BODY = 10 * 1024 * 1024;
const sha = (s: string) => createHash("sha256").update(s).digest();
const sameToken = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

/**
 * Matrix as an application service of the project's own homeserver (design: "How agents reach Matrix").
 *
 * In: the server PUTs transactions to this program's HTTP port; they are checked with the hs_token, handled once per
 * transaction id, and the mentions of this agent that pass the wake filter are appended to a log on disk before the
 * server is answered. `waitForMentions` reads that log by sequence number, so a restart loses nothing: the daemon's
 * own cursor says where to resume, and the server re-sends what it could not deliver while this program was down.
 * Out: the client API with the as_token, as any user of the namespace (`user_id` query parameter).
 */
export class AppserviceMatrix implements MatrixPort {
  private clock: Clock;
  private doFetch: typeof fetch;
  private wait: (ms: number) => Promise<void>;
  private log: (m: string) => void;
  private server?: Server;
  private rows: StoredMention[] = [];
  private txns = new Set<string>();
  private events = new Set<string>();
  private byEvent = new Map<string, StoredMention>();
  private file: string;
  private waiters = new Set<() => void>();
  private namespaces: RegExp[];
  /** Joined members of the rooms a message was seen in; a member event of the room forgets it. */
  private members = new Map<string, string[]>();

  constructor(private o: AppserviceOptions) {
    this.clock = o.clock ?? systemClock;
    this.doFetch = o.fetch ?? fetch;
    this.wait = o.sleep ?? sleep;
    this.log = o.log ?? ((m) => console.error(`[appservice] ${m}`));
    this.namespaces = o.namespaces.map((n) => new RegExp(`^${n}$`));
    const dir = join(o.stateDir, "appservice");
    ensureDir(dir);
    this.file = join(dir, `${o.userId.replace(/[^\w.@-]/g, "_")}.jsonl`);
    for (const r of readJsonl<StoredMention | { t: "txn"; id: string }>(this.file)) {
      if (r.t === "txn") this.txns.add(r.id);
      else { this.rows.push(r); this.events.add(r.eventId); this.byEvent.set(r.eventId, r); }
    }
  }

  /** The port the HTTP server listens on (after `start`; useful with port 0). */
  get port(): number {
    const a = this.server?.address();
    if (!a || typeof a === "string") throw new Error("appservice: not listening");
    return a.port;
  }

  inNamespace(userId: string): boolean { return this.namespaces.some((r) => r.test(userId)); }

  // ---- HTTP: what the homeserver calls -------------------------------------------------------

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.o.listen.port, this.o.listen.host, () => resolve());
    });
    this.log(`listening on ${this.o.listen.host}:${this.port} as ${this.o.userId}`);
  }

  async stop(): Promise<void> {
    for (const w of [...this.waiters]) w();
    const s = this.server;
    this.server = undefined;
    if (s) await new Promise<void>((resolve) => { s.close(() => resolve()); s.closeAllConnections?.(); });
  }

  private reply(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  }

  private authorized(req: IncomingMessage, url: URL): boolean | "missing" {
    const h = req.headers.authorization;
    const token = h?.startsWith("Bearer ") ? h.slice(7) : url.searchParams.get("access_token");
    if (!token) return "missing";
    return sameToken(token, this.o.hsToken);
  }

  private async body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > MAX_BODY) throw new MatrixError(413, "M_TOO_LARGE");
      chunks.push(c as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      // The spec's paths are /_matrix/app/v1/...; the unversioned ones are the old form.
      const m = /^\/_matrix\/app\/(?:v1\/)?(transactions|users|rooms|ping)(?:\/(.*))?$/.exec(url.pathname);
      if (!m) return this.reply(res, 404, { errcode: "M_UNRECOGNIZED", error: "unknown path" });
      const ok = this.authorized(req, url);
      if (ok === "missing") return this.reply(res, 401, { errcode: "M_MISSING_TOKEN", error: "no token" });
      if (!ok) return this.reply(res, 403, { errcode: "M_FORBIDDEN", error: "bad hs_token" });
      const arg = m[2] === undefined ? "" : decodeURIComponent(m[2]);
      if (m[1] === "transactions" && req.method === "PUT" && arg) {
        let json: any;
        try { json = JSON.parse(await this.body(req)); } catch (e) {
          if (e instanceof MatrixError) throw e;
          return this.reply(res, 400, { errcode: "M_BAD_JSON", error: "not JSON" });
        }
        if (!Array.isArray(json?.events)) return this.reply(res, 400, { errcode: "M_BAD_JSON", error: "no events" });
        await this.transaction(arg, json.events);
        return this.reply(res, 200, {});
      }
      if (m[1] === "users" && req.method === "GET" && arg) {
        return this.inNamespace(arg) ? this.reply(res, 200, {}) : this.reply(res, 404, { errcode: "M_NOT_FOUND", error: "not in the namespace" });
      }
      if (m[1] === "rooms" && req.method === "GET" && arg) return this.reply(res, 404, { errcode: "M_NOT_FOUND", error: "no room aliases here" });
      if (m[1] === "ping" && req.method === "POST") { await this.body(req); return this.reply(res, 200, {}); }
      return this.reply(res, 405, { errcode: "M_UNRECOGNIZED", error: "method not allowed" });
    } catch (e) {
      if (e instanceof MatrixError) return this.reply(res, e.status, { errcode: e.errcode, error: e.message });
      this.log(`handling a request failed: ${(e as Error).message}`);
      this.reply(res, 500, { errcode: "M_UNKNOWN", error: "internal error" }); // the server sends the transaction again
    }
  }

  /** One transaction: once per id, mentions persisted before the answer. Throwing makes the server retry it. */
  private async transaction(id: string, events: any[]): Promise<void> {
    if (this.txns.has(id)) return;
    const now = this.clock().getTime();
    const fresh: StoredMention[] = [];
    let seq = this.rows.length ? this.rows[this.rows.length - 1].seq : 0;
    for (const ev of events) {
      if (ev?.type === "m.room.member" && typeof ev.room_id === "string") this.members.delete(ev.room_id);
      if (ev?.type === "m.room.member" && ev.state_key === this.o.userId && ev.content?.membership === "invite") {
        await this.acceptInvite(ev);
        continue;
      }
      if (ev?.type !== "m.room.message" || typeof ev.event_id !== "string" || typeof ev.room_id !== "string" || typeof ev.sender !== "string") continue;
      if (this.events.has(ev.event_id) || fresh.some((f) => f.eventId === ev.event_id)) continue; // a replay of a transaction that was cut short
      if (ev.sender === this.o.userId) continue;
      const c = ev.content ?? {};
      const mentioned = Array.isArray(c["m.mentions"]?.user_ids) && c["m.mentions"].user_ids.includes(this.o.userId); // mention = m.mentions, nothing inferred
      // A room of exactly two joined members (a DM, or #sir once only the owner and the superagent are in it) needs no
      // mention: the other member's message wakes this agent. The sender must still pass the list and the budget. The
      // member list is cached per room (forgotten on a member event), so this is one request per room, not per message.
      {
        const a = this.o.filter.allowed(ev.sender, ev.room_id);
        if (!a.ok) { this.log(`dropped ${ev.event_id} from ${ev.sender}: ${a.reason}`); continue; }
      }
      const pair = !!(await this.twoOf(ev.room_id));
      // A lead's report to the owner (a top-level message in the owner's room that mentions the owner) is woken for the
      // superagent to check it, though the superagent is not mentioned: the program decides this, not the sender.
      const rel = c["m.relates_to"];
      const topLevel = !(rel?.rel_type === "m.thread" && typeof rel.event_id === "string");
      const report = !mentioned && !pair && this.o.reportsIn !== undefined && ev.room_id === this.o.reportsIn && topLevel &&
        Array.isArray(c["m.mentions"]?.user_ids) && this.o.ownerId !== undefined && c["m.mentions"].user_ids.includes(this.o.ownerId) && agentKind(ev.sender) === "lead";
      if (!mentioned && !pair && !report) continue;
      if (c["m.relates_to"]?.rel_type === "m.replace") continue; // an edit does not wake again
      {
        const v = this.o.filter.check(ev.sender, ev.room_id);
        if (!v.ok) { this.log(`dropped ${ev.event_id} from ${ev.sender}: ${v.reason}`); continue; }
      }
      fresh.push({
        t: "m", seq: ++seq, roomId: ev.room_id, eventId: ev.event_id, senderId: ev.sender, ts: typeof ev.origin_server_ts === "number" ? ev.origin_server_ts : now,
        threadRoot: rel?.rel_type === "m.thread" && typeof rel.event_id === "string" ? rel.event_id : null,
        body: typeof c.body === "string" ? c.body : null, receivedMs: now, ...(pair ? { k: "dm" as const } : report ? { k: "report" as const } : {}),
      });
    }
    // One write: the mentions and the transaction mark reach the disk together, or a torn tail is dropped on the next read
    // (and the event-id check above makes the replay harmless).
    appendFileSync(this.file, [...fresh, { t: "txn", id }].map((r) => JSON.stringify(r) + "\n").join(""));
    this.txns.add(id);
    for (const r of fresh) { this.rows.push(r); this.events.add(r.eventId); this.byEvent.set(r.eventId, r); }
    if (fresh.length) for (const w of [...this.waiters]) w();
  }

  /** Join a room this agent was invited to, if the inviter may wake it. A failure is logged, not retried: it must not block the queue. */
  private async acceptInvite(ev: any): Promise<void> {
    // A DM invite is accepted from the owner only. Agents never open DMs to each other: what they say to each other stays in #sir and the work rooms.
    if (ev.content?.is_direct === true && ev.sender !== this.o.ownerId) return this.log(`ignored a DM invite to ${ev.room_id} from ${ev.sender}: only the owner may open a DM`);
    const v = this.o.filter.allowed(String(ev.sender), String(ev.room_id));
    if (!v.ok) return this.log(`ignored an invite to ${ev.room_id} from ${ev.sender}: ${v.reason}`);
    try { await this.join(ev.room_id, this.o.userId); } catch (e) { this.log(`could not join ${ev.room_id}: ${(e as Error).message}`); }
  }

  /** The two joined members of a room when it has exactly two and one of them is this agent; else undefined (also when they cannot be read). */
  private async twoOf(roomId: string): Promise<string[] | undefined> {
    let list = this.members.get(roomId);
    if (!list) {
      try {
        const r = await this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/joined_members`);
        list = Object.keys(r.joined ?? {});
      } catch (e) {
        this.log(`could not read the members of ${roomId}: ${(e as Error).message}`);
        return undefined;
      }
      this.members.set(roomId, list);
    }
    return list.length === 2 && list.includes(this.o.userId) ? list : undefined;
  }

  // ---- the MatrixPort ---------------------------------------------------------------------------

  async waitForMentions(cursor: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<{ mentions: Mention[]; cursor: string }> {
    const after = Number(cursor) || 0;
    const pick = () => this.rows.filter((r) => r.seq > after);
    let rows = pick();
    if (!rows.length && timeoutMs > 0 && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(t); this.waiters.delete(done); signal?.removeEventListener("abort", done); resolve(); };
        const t = setTimeout(done, timeoutMs);
        this.waiters.add(done);
        signal?.addEventListener("abort", done);
      });
      rows = pick();
    }
    const head = this.rows.length ? this.rows[this.rows.length - 1].seq : 0;
    return {
      mentions: rows.map((r) => ({ cursor: String(r.seq), roomId: r.roomId, eventId: r.eventId, senderId: r.senderId, timestampMs: r.ts, threadRoot: r.threadRoot, kind: r.k ?? ("mention" as const), receivedMs: r.receivedMs })),
      cursor: String(Math.max(after, head)),
    };
  }

  async getMessage(roomId: string, eventId: string): Promise<MatrixMessage> {
    const stored = this.byEvent.get(eventId);
    if (stored && stored.roomId === roomId) return { eventId, roomId, senderId: stored.senderId, timestampMs: stored.ts, body: stored.body, threadRoot: stored.threadRoot };
    const ev = await this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/event/${enc(eventId)}`);
    return fromEvent(ev, roomId);
  }

  async readThread(roomId: string, threadRoot: string, limit: number): Promise<MatrixMessage[]> {
    const root = await this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/event/${enc(threadRoot)}`);
    let replies: any[];
    try {
      const r = await this.request("GET", `/_matrix/client/v1/rooms/${enc(roomId)}/relations/${enc(threadRoot)}/m.thread`, { query: { limit: String(Math.max(0, limit - 1)), dir: "b" } });
      replies = [...(r.chunk ?? [])].reverse(); // newest first from the endpoint
    } catch {
      // No /relations on this homeserver (Tuwunel: 404): the room's recent messages carry the same events.
      const page = await this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/messages`, { query: { dir: "b", limit: String(Math.min(limit * 4, 200)) } });
      replies = [...(page.chunk ?? [])].reverse().filter((e: any) => e?.content?.["m.relates_to"]?.event_id === threadRoot);
    }
    return [root, ...replies].map((e: any) => fromEvent(e, roomId, threadRoot)).slice(-limit);
  }

  /** Send a text message. `m.mentions` is always set from the request, never inferred from a reply. */
  /**
   * The typing indicator: an ephemeral EDU, so it shows "… is typing" in the client without a message in the history and
   * without costing any agent context (the room window is 12 messages). `timeout` is what the server keeps it for.
   */
  async typing(roomId: string, typing: boolean, timeoutMs = 40_000): Promise<void> {
    await this.request("PUT", `/_matrix/client/v3/rooms/${enc(roomId)}/typing/${enc(this.o.userId)}`, { query: { user_id: this.o.userId }, body: { typing, timeout: timeoutMs } });
  }

  /**
   * #219: a thread id can itself be a relation event (a worker's report, a reply). Matrix refuses to start a thread from
   * one ("Cannot start threads from an event with a relation"): follow the relation to the thread's root.
   */
  private async threadRootOf(as: string, roomId: string, root: string): Promise<string> {
    let cur = root;
    for (let i = 0; i < 8; i++) {
      let ev: any;
      try { ev = await this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/event/${enc(cur)}`, { as }); } catch { return cur; }
      const rel = ev?.content?.["m.relates_to"];
      if (!rel) return cur;
      const next = rel.rel_type === "m.thread" && typeof rel.event_id === "string"
        ? rel.event_id
        : (rel["m.in_reply_to"]?.event_id ?? (typeof rel.event_id === "string" ? rel.event_id : undefined));
      if (!next || next === cur) return cur;
      cur = next;
    }
    return cur;
  }

  async send(req: SendRequest): Promise<{ eventId: string }> {
    const as = req.sender ?? this.o.userId;
    if (!this.inNamespace(as)) throw new Error(`appservice: ${as} is not in the namespace of this registration`);
    // The ids are also written in the text, so a client that ignores m.mentions still shows whom the message is for.
    const body = req.mentions.length ? `${req.mentions.join(" ")} ${req.body}` : req.body;
    // Markdown the agents write (tables, code, lists) renders only with the HTML form attached.
    const html = matrixHtml(body, req.mentions);
    let root = req.threadRoot;
    for (let attempt = 0; ; attempt++) {
      const content: Record<string, unknown> = { msgtype: "m.text", body, "m.mentions": { user_ids: req.mentions } };
      if (html) { content.format = "org.matrix.custom.html"; content.formatted_body = html; }
      if (root) content["m.relates_to"] = { rel_type: "m.thread", event_id: root, is_falling_back: true, "m.in_reply_to": { event_id: root } };
      // The same transaction id on every retry: the server de-duplicates, so a retry never sends twice.
      try {
        const r = await this.request("PUT", `/_matrix/client/v3/rooms/${enc(req.roomId)}/send/m.room.message/${randomUUID()}`, { as, body: content, retry: true });
        return { eventId: r.event_id as string };
      } catch (e) {
        if (attempt < 4 && root && e instanceof MatrixError && /Cannot start threads from an event with a relation/i.test(e.message)) {
          const next = await this.threadRootOf(as, req.roomId, root);
          if (next !== root) { root = next; continue; }
        }
        throw e;
      }
    }
  }

  // ---- the rest of the namespace's powers: used by the dispatcher and set-up code -------------------

  /** Register a user of the namespace (no password: the appservice acts for it). Already registered is fine. */
  async registerUser(userId: string): Promise<void> {
    if (!this.inNamespace(userId)) throw new Error(`appservice: ${userId} is not in the namespace of this registration`);
    try {
      await this.request("POST", "/_matrix/client/v3/register", { body: { type: "m.login.application_service", username: userId.slice(1, userId.indexOf(":")) } });
    } catch (e) {
      if (!(e instanceof MatrixError && e.errcode === "M_USER_IN_USE")) throw e;
    }
  }

  /** An access token for a user of the namespace, by appservice login (`m.login.application_service`): the slot's runner holds it. */
  async loginUser(userId: string, deviceName = "worker runner"): Promise<string> {
    if (!this.inNamespace(userId)) throw new Error(`appservice: ${userId} is not in the namespace of this registration`);
    const r = await this.request("POST", "/_matrix/client/v3/login", { as: userId, body: { type: "m.login.application_service", identifier: { type: "m.id.user", user: userId.slice(1, userId.indexOf(":")) }, initial_device_display_name: deviceName } });
    if (typeof r.access_token !== "string" || !r.access_token) throw new Error("appservice login: the server returned no access_token");
    return r.access_token;
  }

  /** Log a user of the namespace out of every device: each access token it holds stops working (`POST /logout/all`, as that user). */
  async logoutUser(userId: string): Promise<void> {
    if (!this.inNamespace(userId)) throw new Error(`appservice: ${userId} is not in the namespace of this registration`);
    await this.request("POST", "/_matrix/client/v3/logout/all", { as: userId, body: {}, retry: true });
  }

  /**
   * #298: the lead's direct room with the owner (a room of exactly two members, the lead and the owner). The lead's
   * needs_owner questions go there: the lead cannot post to #sir (only the owner and the superagent are its members), and
   * posting to the room the account was never in answers 403 "cannot join a room that is not public".
   */
  async ownerDm(ownerId: string): Promise<string | undefined> {
    for (const r of await this.joinedRooms(this.o.userId).catch(() => [])) {
      try {
        const res = await this.request("GET", `/_matrix/client/v3/rooms/${enc(r)}/joined_members`, { as: this.o.userId });
        const members = Object.keys(res?.joined ?? {});
        if (members.length === 2 && members.includes(ownerId)) return r;
      } catch { /* try the next room */ }
    }
    return undefined;
  }

  /** #301: the rooms this agent's own account has joined. */
  async rooms(): Promise<string[]> {
    return this.joinedRooms(this.o.userId);
  }

  /** The rooms a user of the namespace has joined. */
  async joinedRooms(userId: string): Promise<string[]> {
    const r = await this.request("GET", "/_matrix/client/v3/joined_rooms", { as: userId });
    return Array.isArray(r.joined_rooms) ? r.joined_rooms.filter((x: unknown): x is string => typeof x === "string") : [];
  }

  async leave(roomId: string, userId: string): Promise<void> {
    await this.request("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/leave`, { as: userId, body: {} });
  }

  /** Re-join a room as this agent's own account (#244: a sender whose membership is `leave` is refused with 403). */
  async joinRoom(roomId: string): Promise<void> {
    await this.join(roomId, this.o.userId);
  }

  async join(roomId: string, userId: string): Promise<void> {
    await this.request("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/join`, { as: userId, body: {} });
  }

  async invite(roomId: string, inviter: string, invitee: string): Promise<void> {
    await this.request("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/invite`, { as: inviter, body: { user_id: invitee } });
  }

  /** Create a private room that does not federate and is not encrypted (no `m.room.encryption` state, ever). */
  async createRoom(o: { as?: string; name: string; topic?: string; invite?: string[] }): Promise<string> {
    const r = await this.request("POST", "/_matrix/client/v3/createRoom", {
      as: o.as ?? this.o.userId,
      body: { name: o.name, ...(o.topic ? { topic: o.topic } : {}), preset: "private_chat", invite: o.invite ?? [], creation_content: { "m.federate": false } },
    });
    return r.room_id as string;
  }

  // ---- the client API ----------------------------------------------------------------------------

  private async request(method: string, path: string, o: { as?: string; body?: unknown; query?: Record<string, string>; retry?: boolean } = {}): Promise<any> {
    const q = new URLSearchParams(o.query);
    q.set("user_id", o.as ?? this.o.userId);
    const url = `${this.o.homeserverUrl}${path}?${q}`;
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      try {
        res = await this.doFetch(url, {
          method,
          headers: { authorization: `Bearer ${this.o.asToken}`, ...(o.body !== undefined ? { "content-type": "application/json" } : {}) },
          ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
        });
      } catch (e) {
        if (!o.retry || attempt >= 3) throw e;
        await this.wait(500);
        continue;
      }
      const text = await res.text();
      let j: any = {};
      try { j = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
      if (res.ok) return j;
      const transient = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
      if (o.retry && transient && attempt < 3) { await this.wait(Math.min(Number(j.retry_after_ms) || 500, 5000)); continue; }
      throw new MatrixError(res.status, j.errcode ?? "M_UNKNOWN", String(j.error ?? text).slice(0, 200));
    }
  }
}

const enc = encodeURIComponent;

function fromEvent(e: any, roomId: string, root?: string): MatrixMessage {
  const rel = e.content?.["m.relates_to"];
  return {
    eventId: e.event_id, roomId, senderId: e.sender, timestampMs: e.origin_server_ts,
    body: typeof e.content?.body === "string" ? e.content.body : null,
    threadRoot: rel?.rel_type === "m.thread" ? rel.event_id : (root ?? null),
  };
}
