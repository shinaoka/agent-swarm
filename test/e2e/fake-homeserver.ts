import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface Ev {
  event_id: string;
  type: string;
  room_id: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, any>;
  state_key?: string;
}

interface Registration { name: string; asToken: string; hsToken: string; url: string; users: RegExp[]; queue: Promise<unknown> }
interface Room { members: Map<string, "join" | "invite" | "leave">; events: Ev[] }

/**
 * A homeserver in-process on localhost, for the end-to-end test: what the program, the dispatcher and the worker runner
 * call, and nothing more. Client API: register and login (appservice), join, invite, leave, joined rooms and members, send
 * (idempotent by transaction id), event, relations (threads), and the classic /sync with a room filter. Appservice
 * pushes: every event of a room that has a member in a registration's namespace is PUT to that registration, in order, one
 * transaction at a time, and an invite of a namespace user is pushed too. The server is as simple as it can be: no power
 * levels beyond "a joined member may invite", no federation, no state beyond membership.
 */
export class FakeHomeserver {
  url = "";
  readonly serverName: string;
  readonly users = new Set<string>();
  readonly tokens = new Map<string, string>();
  readonly rooms = new Map<string, Room>();
  readonly registrations: Registration[] = [];
  /** Every request the program made, as `METHOD /path` (no query), for the test to read. */
  readonly requests: string[] = [];
  readonly pushed: Array<{ to: string; txn: string; events: string[] }> = [];
  private events: Ev[] = [];
  private ts = 1_700_000_000_000;
  private n = 0;
  private txn = 0;
  private sends = new Map<string, string>();
  private waiters: Array<() => void> = [];
  private http!: Server;

  constructor(serverName = "localhost") { this.serverName = serverName; }

  async start(): Promise<void> {
    this.http = createServer((req, res) => void this.route(req, res).catch((e) => this.json(res, 500, { errcode: "M_UNKNOWN", error: String(e?.message ?? e) })));
    await new Promise<void>((r) => this.http.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.http.address() as any).port}`;
  }
  async stop(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise<void>((r) => this.http.close(() => r()));
  }

  // ---- set-up, as the owner's client would do it ----------------------------------------------------

  registerAppservice(r: { name: string; asToken: string; hsToken: string; url: string; users: string[] }): void {
    this.registrations.push({ ...r, users: r.users.map((u) => new RegExp(`^${u}$`)), queue: Promise.resolve() });
  }
  addUser(id: string): void { this.users.add(id); }
  /** A room with these members already joined; the first creates it. The state is set directly, with no events: the room exists before the test starts. */
  createRoom(id: string, members: string[]): void {
    this.rooms.set(id, { members: new Map(members.map((m) => [m, "join" as const])), events: [] });
  }
  /** What a person typing in a client does: a message as `sender` (who must be joined). */
  say(sender: string, roomId: string, body: string, o: { mentions?: string[]; thread?: string } = {}): Ev {
    return this.message(sender, roomId, {
      msgtype: "m.text", body, ...(o.mentions ? { "m.mentions": { user_ids: o.mentions } } : {}),
      ...(o.thread ? { "m.relates_to": { rel_type: "m.thread", event_id: o.thread, is_falling_back: true, "m.in_reply_to": { event_id: o.thread } } } : {}),
    });
  }
  /** The owner's client opens a DM: a room of two, the invitee not yet joined. */
  invite(roomId: string, inviter: string, invitee: string, direct = false): void {
    this.setMember(roomId, invitee, "invite", inviter, direct ? { is_direct: true } : {});
  }
  /** Resolves when every push so far has been answered. */
  async settled(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      const before = this.pushed.length;
      await Promise.all(this.registrations.map((r) => r.queue));
      if (this.pushed.length === before) return;
    }
  }

  // ---- what the test reads ---------------------------------------------------------------------------

  messages(roomId: string): Ev[] { return this.events.filter((e) => e.room_id === roomId && e.type === "m.room.message"); }
  members(roomId: string): string[] { return [...(this.rooms.get(roomId)?.members ?? [])].filter(([, s]) => s === "join").map(([u]) => u); }

  // ---- the model ---------------------------------------------------------------------------------------

  private room(id: string): Room {
    const r = this.rooms.get(id);
    if (!r) throw new HsError(404, "M_NOT_FOUND", `no room ${id}`);
    return r;
  }
  private emit(ev: Omit<Ev, "event_id" | "origin_server_ts">): Ev {
    const e: Ev = { event_id: `$ev${++this.n}`, origin_server_ts: ++this.ts, ...ev };
    this.room(ev.room_id).events.push(e);
    this.events.push(e);
    for (const w of this.waiters.splice(0)) w();
    this.push(e);
    return e;
  }
  private message(sender: string, roomId: string, content: Record<string, any>): Ev {
    if (this.room(roomId).members.get(sender) !== "join") throw new HsError(403, "M_FORBIDDEN", `${sender} is not in ${roomId}`);
    return this.emit({ type: "m.room.message", room_id: roomId, sender, content });
  }
  private setMember(roomId: string, user: string, state: "join" | "invite" | "leave", sender: string, extra: Record<string, any> = {}): Ev {
    this.room(roomId).members.set(user, state);
    return this.emit({ type: "m.room.member", room_id: roomId, sender, state_key: user, content: { membership: state, ...extra } });
  }

  /** Queue the event for every registration with a user in the room (or the member event's subject); one transaction each, in order. */
  private push(e: Ev): void {
    const room = this.room(e.room_id);
    for (const r of this.registrations) {
      const involved = [...room.members.keys()].some((u) => r.users.some((re) => re.test(u))) || (e.state_key !== undefined && r.users.some((re) => re.test(e.state_key!)));
      if (!involved) continue;
      r.queue = r.queue.then(async () => {
        const txn = `t${++this.txn}`;
        this.pushed.push({ to: r.name, txn, events: [e.event_id] });
        try {
          await fetch(`${r.url}/_matrix/app/v1/transactions/${txn}`, { method: "PUT", headers: { authorization: `Bearer ${r.hsToken}`, "content-type": "application/json" }, body: JSON.stringify({ events: [e] }) });
        } catch { /* the registration is down: the real server retries; this one does not */ }
      });
    }
  }

  // ---- HTTP --------------------------------------------------------------------------------------------

  private json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  /** Who is calling: a user's token, or an appservice's token acting as `user_id` of its namespace. */
  private who(req: IncomingMessage, u: URL): string {
    const h = req.headers.authorization;
    const token = h?.startsWith("Bearer ") ? h.slice(7) : "";
    const user = this.tokens.get(token);
    if (user) return user;
    const reg = this.registrations.find((r) => r.asToken === token);
    if (!reg) throw new HsError(401, "M_UNKNOWN_TOKEN", "unknown token");
    const as = u.searchParams.get("user_id");
    if (!as || !reg.users.some((re) => re.test(as))) throw new HsError(403, "M_FORBIDDEN", `${as} is not in the namespace of ${reg.name}`);
    return as;
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const u = new URL(req.url ?? "/", this.url);
    let body: any = {};
    if (req.method === "POST" || req.method === "PUT") {
      let text = "";
      for await (const c of req) text += c;
      body = text ? JSON.parse(text) : {};
    }
    const path = decodeURIComponent(u.pathname);
    this.requests.push(`${req.method} ${path}`);
    try {
      return this.json(res, 200, await this.handle(req, u, path, body));
    } catch (e) {
      if (e instanceof HsError) return this.json(res, e.status, { errcode: e.errcode, error: e.message });
      throw e;
    }
  }

  private async handle(req: IncomingMessage, u: URL, path: string, body: any): Promise<unknown> {
    const method = req.method!;
    const C = "/_matrix/client/v3";
    if (method === "POST" && path === `${C}/register`) {
      const reg = this.registrations.find((r) => r.asToken === (req.headers.authorization ?? "").slice(7));
      if (!reg || body.type !== "m.login.application_service") throw new HsError(401, "M_MISSING_TOKEN", "appservice registration only");
      const id = `@${body.username}:${this.serverName}`;
      if (!reg.users.some((re) => re.test(id))) throw new HsError(400, "M_EXCLUSIVE", `${id} is not in the namespace of ${reg.name}`);
      if (this.users.has(id)) throw new HsError(400, "M_USER_IN_USE", "taken");
      this.users.add(id);
      return { user_id: id };
    }
    if (method === "POST" && path === `${C}/login`) {
      const reg = this.registrations.find((r) => r.asToken === (req.headers.authorization ?? "").slice(7));
      if (!reg || body.type !== "m.login.application_service") throw new HsError(403, "M_FORBIDDEN", "appservice login only");
      const id = `@${body.identifier?.user}:${this.serverName}`;
      if (!this.users.has(id) || !reg.users.some((re) => re.test(id))) throw new HsError(403, "M_FORBIDDEN", `no user ${id} of ${reg.name}`);
      const token = `tok-${randomUUID()}`;
      this.tokens.set(token, id);
      return { user_id: id, access_token: token, device_id: `D${this.n++}` };
    }
    if (method === "POST" && path === `${C}/logout/all`) {
      // an appservice acting for a user of its namespace: every token of that user stops working
      const reg = this.registrations.find((r) => r.asToken === (req.headers.authorization ?? "").slice(7));
      const id = u.searchParams.get("user_id") ?? "";
      if (!reg || !reg.users.some((re) => re.test(id))) throw new HsError(403, "M_FORBIDDEN", "not a user of this appservice");
      for (const [t, user] of [...this.tokens]) if (user === id) this.tokens.delete(t);
      return {};
    }
    if (method === "GET" && path === `${C}/sync`) return this.sync(this.who(req, u), u);
    const me = this.who(req, u);
    if (method === "GET" && path === `${C}/joined_rooms`) return { joined_rooms: [...this.rooms].filter(([, r]) => r.members.get(me) === "join").map(([id]) => id) };
    let m: RegExpExecArray | null;
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/joined_members$`).exec(path))) {
      const r = this.room(m[1]);
      if (r.members.get(me) !== "join") throw new HsError(403, "M_FORBIDDEN", "not in the room");
      return { joined: Object.fromEntries(this.members(m[1]).map((x) => [x, {}])) };
    }
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/join$`).exec(path))) {
      const st = this.room(m[1]).members.get(me);
      if (st !== "invite" && st !== "join") throw new HsError(403, "M_FORBIDDEN", "not invited");
      if (st === "invite") this.setMember(m[1], me, "join", me);
      return { room_id: m[1] };
    }
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/leave$`).exec(path))) {
      this.setMember(m[1], me, "leave", me);
      return {};
    }
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/invite$`).exec(path))) {
      const r = this.room(m[1]);
      if (r.members.get(me) !== "join") throw new HsError(403, "M_FORBIDDEN", "the inviter is not in the room");
      if (r.members.get(body.user_id) === "join") throw new HsError(403, "M_FORBIDDEN", `${body.user_id} is already in the room`);
      this.setMember(m[1], body.user_id, "invite", me);
      return {};
    }
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/send/m\\.room\\.message/([^/]+)$`).exec(path)) && method === "PUT") {
      const key = `${me}|${m[1]}|${m[2]}`;
      const seen = this.sends.get(key);
      if (seen) return { event_id: seen };
      const e = this.message(me, m[1], body);
      this.sends.set(key, e.event_id);
      return { event_id: e.event_id };
    }
    if ((m = new RegExp(`^${C}/rooms/([^/]+)/event/(.+)$`).exec(path))) {
      const e = this.room(m[1]).events.find((x) => x.event_id === m![2]);
      if (!e) throw new HsError(404, "M_NOT_FOUND", "no such event");
      return e;
    }
    if ((m = new RegExp(`^/_matrix/client/v1/rooms/([^/]+)/relations/([^/]+)/m\\.thread$`).exec(path))) {
      const all = this.room(m[1]).events.filter((e) => e.content["m.relates_to"]?.rel_type === "m.thread" && e.content["m.relates_to"].event_id === m![2]).reverse(); // dir=b: newest first
      return { chunk: all.slice(0, Number(u.searchParams.get("limit") ?? 50)) };
    }
    throw new HsError(404, "M_UNRECOGNIZED", `${method} ${path}`);
  }

  /** The classic /sync: message events of the rooms the user has joined (limited by the filter's room list), from the global position `since`. */
  private async sync(user: string, u: URL): Promise<unknown> {
    const filter = u.searchParams.get("filter") ? JSON.parse(u.searchParams.get("filter")!) : {};
    const only: string[] | undefined = filter.room?.rooms;
    const from = Number(u.searchParams.get("since") ?? 0);
    const wait = Number(u.searchParams.get("timeout") ?? 0);
    const fresh = () => this.events.slice(from).filter((e) => e.type === "m.room.message" && this.rooms.get(e.room_id)?.members.get(user) === "join" && (!only || only.includes(e.room_id)));
    if (!fresh().length && wait > 0 && u.searchParams.has("since")) await new Promise<void>((r) => { const t = setTimeout(r, wait); this.waiters.push(() => { clearTimeout(t); r(); }); });
    const join: Record<string, any> = {};
    for (const e of fresh()) (join[e.room_id] ??= { timeline: { events: [] } }).timeline.events.push(e);
    return { next_batch: String(this.events.length), rooms: { join } };
  }
}

class HsError extends Error {
  constructor(readonly status: number, readonly errcode: string, message: string) { super(message); }
}
