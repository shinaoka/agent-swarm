import { InboundItem } from "./run.js";
import { Inbox } from "./util.js";

export type RunFn = (lane: string, first: InboundItem[], inbox: Inbox<InboundItem>) => Promise<void>;
export type Dispatch = "started" | "queued" | "skipped";

/**
 * One run per lane at a time. A lane is a Matrix thread (`thread:<root>`) or a job (`job:<id>`).
 * An item for a lane that is running goes into that run's inbox and is taken between its steps.
 */
export class Lanes {
  private active = new Map<string, Inbox<InboundItem>>();
  /** Running lanes' promises; tests and shutdown await them. */
  readonly running = new Set<Promise<void>>();
  /** Serial runs: one across all lanes at a time (the superagent is one mind; a conversation is not run twice at once). */
  private tail: Promise<void> = Promise.resolve();
  private gate: () => void = () => {};
  constructor(private runFn: RunFn, private log: (m: string) => void = () => {}, private serial = false) {}

  private async acquire(): Promise<() => void> {
    if (!this.serial) return () => {};
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => { release = r; });
    await prev;
    return release;
  }

  isBusy(lane: string): boolean {
    return this.active.has(lane);
  }

  dispatch(lane: string, item: InboundItem, opts: { skipIfBusy?: boolean; urgent?: boolean } = {}): Dispatch {
    const inbox = this.active.get(lane);
    if (inbox) {
      if (opts.skipIfBusy) return "skipped";
      if (opts.urgent) inbox.pushUrgent(item); else inbox.push(item);
      return "queued";
    }
    const box = new Inbox<InboundItem>();
    this.active.set(lane, box);
    const p = (async () => {
      let first = [item];
      const release = await this.acquire();
      try {
        for (;;) {
          try {
            await this.runFn(lane, first, box);
          } catch (e) {
            this.log(`lane ${lane}: run failed: ${(e as Error).message}`);
          }
          // Something arrived after the run stopped looking: it starts the next run.
          first = box.drain();
          if (!first.length) break;
        }
      } finally {
        this.active.delete(lane);
        release();
      }
    })().finally(() => this.running.delete(p));
    this.running.add(p);
    return "started";
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }
}
