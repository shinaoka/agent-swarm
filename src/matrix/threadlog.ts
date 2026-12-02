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
  read(root: string, afterEventId?: string, limit = 200): ThreadEntry[] {
    const all = readJsonl<ThreadEntry>(this.file(root));
    const i = afterEventId ? all.findIndex((e) => e.eventId === afterEventId) : -1;
    return all.slice(i + 1).slice(-limit);
  }
}
