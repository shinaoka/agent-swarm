import { randomUUID } from "node:crypto";
import type { ChannelConfig } from "./config.js";

export interface MatrixEvent {
  event_id: string;
  type: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, any>;
}

export interface SyncResult { nextBatch: string; events: MatrixEvent[] }

export class MatrixError extends Error {
  constructor(readonly status: number, readonly errcode: string, message: string) { super(message); }
}

/** The few client-server calls the plugin needs (classic /sync, send, relations, event), over fetch. */
export class MatrixClient {
  constructor(private readonly cfg: ChannelConfig, private readonly fetchImpl: typeof fetch = fetch) {}

  private async call(method: string, path: string, opts: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {}): Promise<any> {
    const url = new URL(`${this.cfg.homeserver}/_matrix/client/v3${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${this.cfg.accessToken}`, ...(opts.body ? { "content-type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal,
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* leave empty */ }
    if (!res.ok) throw new MatrixError(res.status, String(json.errcode ?? ""), `${method} ${path}: ${res.status} ${json.error ?? text.slice(0, 200)}`);
    return json;
  }

  /**
   * Long poll. Only the job's room, only message events, no presence, no account data, no state: the server holds the
   * request until an event arrives or `timeoutMs` passes, so an event is returned at once.
   */
  async sync(since: string | undefined, timeoutMs: number, signal?: AbortSignal): Promise<SyncResult> {
    const filter = {
      presence: { not_types: ["*"] },
      account_data: { not_types: ["*"] },
      room: {
        rooms: [this.cfg.roomId],
        ephemeral: { not_types: ["*"] },
        account_data: { not_types: ["*"] },
        state: { not_types: ["*"] },
        timeline: { types: ["m.room.message"], limit: 50 },
      },
    };
    const query: Record<string, string> = { timeout: String(timeoutMs), filter: JSON.stringify(filter), set_presence: "offline" };
    if (since) query.since = since;
    const j = await this.call("GET", "/sync", { query, signal });
    const events: MatrixEvent[] = j.rooms?.join?.[this.cfg.roomId]?.timeline?.events ?? [];
    return { nextBatch: String(j.next_batch), events };
  }

  /** Send into the job thread. `replyTo` is the thread fallback (latest thread event, else the root). */
  async sendToThread(body: string, mentions: string[], replyTo: string): Promise<string> {
    const content = {
      msgtype: "m.text",
      body,
      "m.mentions": { user_ids: mentions },
      "m.relates_to": {
        rel_type: "m.thread",
        event_id: this.cfg.threadRoot,
        is_falling_back: true,
        "m.in_reply_to": { event_id: replyTo },
      },
    };
    const j = await this.call("PUT", `/rooms/${encodeURIComponent(this.cfg.roomId)}/send/m.room.message/${randomUUID()}`, { body: content });
    return String(j.event_id);
  }

  /** The root and the newest `limit` replies of the thread, oldest first. */
  async readThread(limit: number): Promise<MatrixEvent[]> {
    const room = encodeURIComponent(this.cfg.roomId);
    const root = await this.call("GET", `/rooms/${room}/event/${encodeURIComponent(this.cfg.threadRoot)}`);
    const rel = await this.call("GET", `/rooms/${room}/relations/${encodeURIComponent(this.cfg.threadRoot)}/m.thread`, { query: { dir: "b", limit: String(limit) } });
    const replies: MatrixEvent[] = [...(rel.chunk ?? [])].reverse();
    return [root as MatrixEvent, ...replies];
  }
}
