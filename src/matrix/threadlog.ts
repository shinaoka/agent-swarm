import { readdirSync } from "node:fs";
import { join } from "node:path";
import { appendJsonl, readJsonl } from "../util.js";

export interface ThreadEntry { eventId: string; senderId: string; timestampMs: number; body: string; from: "owner" | "agent" | "other" | "system"; /** The thread root, when the message is a reply. */ thread?: string }

/**
 * The thread transcripts the program has seen or sent, in its state directory. The context of a run
 * is built from these, so it does not depend on the transport being able to list a thread.
 */
export class ThreadLog {
  constructor(private dir: string) {}
  private file(root: string) { return join(this.dir, "threads", `${root.replace(/[^\w.!:$-]/g, "_")}.jsonl`); }
  add(root: string, e: ThreadEntry): void { appendJsonl(this.file(root), e); }
  /**
   * One message by its event id, across every transcript this agent keeps: the truncation marker in `matrix_read` names an
   * event, and until this existed an agent that met the marker could not read the rest (#149).
   */
  find(eventId: string): ThreadEntry | undefined {
    let files: string[] = [];
    try { files = readdirSync(join(this.dir, "threads")); } catch { return undefined; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      for (const e of readJsonl<ThreadEntry>(join(this.dir, "threads", f))) if (e.eventId === eventId) return e;
    }
    return undefined;
  }

  read(root: string, afterEventId?: string, limit = 200): ThreadEntry[] {
    const all = readJsonl<ThreadEntry>(this.file(root));
    const i = afterEventId ? all.findIndex((e) => e.eventId === afterEventId) : -1;
    return all.slice(i + 1).slice(-limit);
  }

  /**
   * Every message in every transcript, each once (a message is kept in its thread's transcript and in the room's), with
   * the transcript it is in, oldest first. `sinceMs` filters by the message's own time (#184: what the lead saw and said
   * across its threads since its previous run).
   */
  all(sinceMs = 0, limit = 400): Array<ThreadEntry & { root: string }> {
    let files: string[] = [];
    try { files = readdirSync(join(this.dir, "threads")); } catch { return []; }
    const byId = new Map<string, ThreadEntry & { root: string }>();
    for (const f of files.filter((x) => x.endsWith(".jsonl")).sort()) {
      const root = f.slice(0, -".jsonl".length);
      for (const e of readJsonl<ThreadEntry>(join(this.dir, "threads", f))) {
        if (e.timestampMs < sinceMs) continue;
        const have = byId.get(e.eventId);
        if (!have || (have.root.startsWith("room:") && !root.startsWith("room:"))) byId.set(e.eventId, { ...e, root });
      }
    }
    return [...byId.values()].sort((a, b) => a.timestampMs - b.timestampMs).slice(-limit);
  }
}
