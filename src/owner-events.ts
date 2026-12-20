import { join } from "node:path";
import { appendJsonl, readJsonl } from "./util.js";

/**
 * The owner's messages the superagent has seen, in the project state directory shared by every agent (#207 E). The owner
 * may write a decision in the swarm room (#sir) or the superagent's DM; the lead is not in that room. The superagent
 * publishes the owner's own event here, so a lead can read the message (its event id, thread and text) and use it as the
 * evidence for `owner_confirm` without the relayed copy being the only record. The event id is the authority either way.
 */
export interface SharedOwnerEvent {
  event_id: string;
  time: string;
  /** The thread root in the room where the owner wrote it. */
  thread?: string;
  /** The Matrix room the owner wrote in. */
  room?: string;
  body: string;
}

const FILE = "owner-events.jsonl";

/** Publish one owner message to the shared store (called by the superagent when it records the owner's instruction). */
export function appendSharedOwnerEvent(dir: string, e: SharedOwnerEvent): void {
  if (!dir || !e.event_id || typeof e.body !== "string") return;
  appendJsonl(join(dir, FILE), { event_id: e.event_id, time: e.time, ...(e.thread ? { thread: e.thread } : {}), ...(e.room ? { room: e.room } : {}), body: e.body });
}

/** The shared owner messages, oldest first, each event once (a replayed line is the same message). */
export function readSharedOwnerEvents(dir: string | undefined): SharedOwnerEvent[] {
  if (!dir) return [];
  const seen = new Set<string>();
  const out: SharedOwnerEvent[] = [];
  for (const e of readJsonl<SharedOwnerEvent>(join(dir, FILE))) {
    if (!e || typeof e.event_id !== "string" || typeof e.body !== "string" || seen.has(e.event_id)) continue;
    seen.add(e.event_id);
    out.push(e);
  }
  return out;
}
