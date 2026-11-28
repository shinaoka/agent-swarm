import { createInterface } from "node:readline";
import { MatrixMessage, MatrixPort, Mention, SendRequest } from "./types.js";

/**
 * A stand-in for Matrix on the terminal, to try the program without Koushi.
 * A line of input is a message from the owner: `text` starts a new thread, `@t3 text` writes in thread t3.
 * Replies are printed.
 */
export class ConsoleMatrix implements MatrixPort {
  private queue: Mention[] = [];
  private msgs = new Map<string, MatrixMessage>();
  private wake?: () => void;
  private n = 0;
  private last?: string;

  constructor(private o: { roomId: string; ownerId: string; input?: NodeJS.ReadableStream; print?: (s: string) => void }) {
    const rl = createInterface({ input: o.input ?? process.stdin });
    rl.on("line", (line) => {
      const m = /^@(\w+)\s+(.*)$/.exec(line);
      const root = m ? m[1] : null;
      const body = m ? m[2] : line;
      if (!body.trim()) return;
      const eventId = `$c${++this.n}`;
      if (!root) this.last = eventId;
      this.msgs.set(eventId, { eventId, roomId: o.roomId, senderId: o.ownerId, timestampMs: Date.now(), body, threadRoot: root ?? this.last });
      this.queue.push({ cursor: String(this.n), roomId: o.roomId, eventId, senderId: o.ownerId, timestampMs: Date.now(), threadRoot: root, kind: "mention" });
      this.wake?.();
    });
  }

  async waitForMentions(cursor: string | undefined, timeoutMs: number, signal?: AbortSignal) {
    if (!this.queue.length) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, timeoutMs);
        this.wake = () => { clearTimeout(t); resolve(); };
        signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); });
      });
    }
    const mentions = this.queue.splice(0);
    return { mentions, cursor: String(this.n) };
  }
  async getMessage(_room: string, eventId: string) {
    const m = this.msgs.get(eventId);
    if (!m) throw new Error(`unknown event ${eventId}`);
    return m;
  }
  async readThread(): Promise<MatrixMessage[]> { return []; }
  async send(r: SendRequest) {
    const eventId = `$a${++this.n}`;
    (this.o.print ?? console.log)(`\n[agent${r.threadRoot ? ` @${r.threadRoot}` : ""}${r.mentions.length ? ` → ${r.mentions.join(" ")}` : ""}] ${r.body}\n`);
    return { eventId };
  }
}
