import { randomUUID } from "node:crypto";
import type { ChannelConfig } from "./config.js";
import { matrixHtml } from "../matrix/html.js";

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

  /** How long one request of the plugin may wait for the homeserver (a turn must not hang on it, #32). */
  private readonly timeoutMs?: number;

  private async call(method: string, path: string, opts: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {}): Promise<any> {
    const url = new URL(`${this.cfg.homeserver}/_matrix/client/v3${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    // A request of the plugin has a deadline: a homeserver that never answers (the `/relations` 404 case of 2026-12-04)
    // used to hang the worker's turn for ever, which is the tool-level timeout this issue asks for.
    const res = await this.fetchImpl(url, {
      method,
      headers: { authorization: `Bearer ${this.cfg.accessToken}`, ...(opts.body ? { "content-type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: opts.signal ?? AbortSignal.timeout(this.timeoutMs ?? 30_000),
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
    const html = matrixHtml(body, mentions);
    const content = {
      msgtype: "m.text",
      body,
      ...(html ? { format: "org.matrix.custom.html", formatted_body: html } : {}),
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
    let replies: MatrixEvent[];
    try {
      const rel = await this.call("GET", `/rooms/${room}/relations/${encodeURIComponent(this.cfg.threadRoot)}/m.thread`, { query: { dir: "b", limit: String(limit) } });
      replies = [...(rel.chunk ?? [])].reverse();
    } catch {
      // A homeserver that does not implement /relations (Tuwunel answers 404) still has the messages: read the room and
      // keep what relates to this thread. The worker's job thread is not optional.
      const page = await this.call("GET", `/rooms/${room}/messages`, { query: { dir: "b", limit: String(Math.min(limit * 4, 200)) } });
      replies = [...(page.chunk ?? [])].reverse().filter((e: any) => isMessageInThread(e as MatrixEvent, this.cfg.threadRoot));
    }
    return [root as MatrixEvent, ...replies];
  }
}

/** A message of the job's thread (the root or a reply), not an edit of one. */
export function isMessageInThread(ev: MatrixEvent, root: string): boolean {
  if (ev.type !== "m.room.message") return false;
  const rel = ev.content?.["m.relates_to"];
  if (rel?.rel_type === "m.replace") return false; // an edit is not a new message
  return ev.event_id === root || (rel?.rel_type === "m.thread" && rel.event_id === root);
}

/** True if the event names `user` in `m.mentions.user_ids`. */
export function mentionsUser(ev: MatrixEvent, user: string): boolean {
  const ids = ev.content?.["m.mentions"]?.user_ids;
  return Array.isArray(ids) && ids.includes(user);
}
