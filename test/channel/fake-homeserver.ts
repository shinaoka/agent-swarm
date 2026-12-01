import { createServer, type Server } from "node:http";
import type { MatrixEvent } from "../../src/channel/matrix.js";

/** A homeserver in-process on localhost: just enough of /sync, send, event and relations for one room. */
export class FakeHomeserver {
  readonly events: MatrixEvent[] = [];
  readonly syncQueries: URLSearchParams[] = [];
  readonly sent: Array<Record<string, any>> = [];
  failSyncWith: number | null = null;
  private seq = 0;
  private waiters: Array<() => void> = [];
  private http!: Server;
  url = "";

  constructor(readonly room: string, readonly token: string) {}

  async start(): Promise<void> {
    this.http = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((r) => this.http.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.http.address() as any).port}`;
  }
  async stop(): Promise<void> {
    this.http.closeAllConnections();
    await new Promise<void>((r) => this.http.close(() => r()));
  }

  /** An event as the server stores it (a message in the room). */
  add(sender: string, content: Record<string, any>, id?: string): MatrixEvent {
    const ev: MatrixEvent = { event_id: id ?? `$e${++this.seq}`, type: "m.room.message", sender, origin_server_ts: 1_000 + this.events.length, content };
    this.events.push(ev);
    for (const w of this.waiters.splice(0)) w();
    return ev;
  }

  private json(res: any, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private async route(req: any, res: any) {
    const u = new URL(req.url, this.url);
    if (req.headers.authorization !== `Bearer ${this.token}`) return this.json(res, 401, { errcode: "M_UNKNOWN_TOKEN", error: "bad token" });
    const room = encodeURIComponent(this.room);
    if (u.pathname === "/_matrix/client/v3/sync") {
      this.syncQueries.push(u.searchParams);
      if (this.failSyncWith) return this.json(res, this.failSyncWith, { errcode: "M_UNKNOWN", error: "boom" });
      const since = u.searchParams.get("since");
      const from = since ? Number(since) : 0;
      const wait = Number(u.searchParams.get("timeout") ?? 0);
      if (this.events.length <= from && wait > 0) {
        await new Promise<void>((r) => { const t = setTimeout(r, wait); this.waiters.push(() => { clearTimeout(t); r(); }); });
      }
      const fresh = this.events.slice(from);
      return this.json(res, 200, { next_batch: String(this.events.length), rooms: { join: fresh.length ? { [this.room]: { timeline: { events: fresh } } } : {} } });
    }
    const send = u.pathname.match(new RegExp(`^/_matrix/client/v3/rooms/${room}/send/m\\.room\\.message/[^/]+$`));
    if (send && req.method === "PUT") {
      let body = ""; for await (const c of req) body += c;
      const content = JSON.parse(body);
      this.sent.push(content);
      const ev = this.add("@w1:test", content);
      return this.json(res, 200, { event_id: ev.event_id });
    }
    const one = u.pathname.match(new RegExp(`^/_matrix/client/v3/rooms/${room}/event/(.+)$`));
    if (one) {
      const ev = this.events.find((e) => e.event_id === decodeURIComponent(one[1]));
      return ev ? this.json(res, 200, ev) : this.json(res, 404, { errcode: "M_NOT_FOUND" });
    }
    const rel = u.pathname.match(new RegExp(`^/_matrix/client/v3/rooms/${room}/relations/(.+)/m\\.thread$`));
    if (rel) {
      const root = decodeURIComponent(rel[1]);
      const all = this.events.filter((e) => e.content["m.relates_to"]?.rel_type === "m.thread" && e.content["m.relates_to"].event_id === root).reverse(); // dir=b: newest first
      return this.json(res, 200, { chunk: all.slice(0, Number(u.searchParams.get("limit") ?? 50)) });
    }
    return this.json(res, 404, { errcode: "M_UNRECOGNIZED" });
  }
}
