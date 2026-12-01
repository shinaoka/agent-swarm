import { readFileSync } from "node:fs";

/** What the dispatcher writes when it prepares a slot. One JSON file, readable by the slot's account only (it holds a token). */
export interface ChannelConfig {
  /** Base URL of the homeserver, e.g. `https://matrix.example.net`. */
  homeserver: string;
  /** The slot's Matrix user id, e.g. `@host-w1:example.net`. */
  userId: string;
  accessToken: string;
  /** The job's room. */
  roomId: string;
  /** Event id of the thread's root message. */
  threadRoot: string;
  /** Matrix user ids whose messages may wake the worker: the job's lead and the superagent. */
  allowedSenders: string[];
  /** At most `max` wakes per sender within `windowSeconds`; more are dropped (still readable with matrix_read). */
  wakeBudget: { max: number; windowSeconds: number };
}

const USER_ID = /^@[^:\s]+:\S+$/;

function str(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  if (typeof v !== "string" || v === "") throw new Error(`channel config: "${k}" must be a non-empty string`);
  return v;
}

export function parseChannelConfig(text: string): ChannelConfig {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch (e) { throw new Error(`channel config: not valid JSON (${(e as Error).message})`); }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("channel config: must be a JSON object");
  const o = raw as Record<string, unknown>;
  const homeserver = str(o, "homeserver").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(homeserver)) throw new Error('channel config: "homeserver" must be an http(s) URL');
  const userId = str(o, "user_id");
  if (!USER_ID.test(userId)) throw new Error('channel config: "user_id" must look like @name:server');
  const senders = o.allowed_senders;
  if (!Array.isArray(senders) || senders.length === 0 || !senders.every((s) => typeof s === "string" && USER_ID.test(s))) {
    throw new Error('channel config: "allowed_senders" must be a non-empty array of Matrix user ids');
  }
  const wb = (o.wake_budget ?? {}) as Record<string, unknown>;
  const max = wb.max ?? 5;
  const windowSeconds = wb.window_seconds ?? 600;
  if (!Number.isInteger(max) || (max as number) < 1 || typeof windowSeconds !== "number" || windowSeconds <= 0) {
    throw new Error('channel config: "wake_budget" needs integer max >= 1 and window_seconds > 0');
  }
  return {
    homeserver, userId, accessToken: str(o, "access_token"), roomId: str(o, "room_id"), threadRoot: str(o, "thread_root"),
    allowedSenders: senders as string[], wakeBudget: { max: max as number, windowSeconds },
  };
}

export function loadChannelConfig(path: string): ChannelConfig {
  return parseChannelConfig(readFileSync(path, "utf8"));
}
