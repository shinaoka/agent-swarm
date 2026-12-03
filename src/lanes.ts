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
  /** When the lane's current run started: a run that never returns must not hold the lane for ever. */
  private since = new Map<string, number>();
  /** Running lanes' promises; tests and shutdown await them. */
  readonly running = new Set<Promise<void>>();
  /**
   * Serial runs: one across all lanes at a time (the superagent is one mind; a conversation is not run twice at once).
   * The waiters are ordered, and a lane holding the owner's message goes to the front: otherwise a stream of lead
   * reports takes every turn and the owner's question waits behind them (it did, three times, on 2026-12-03).
   */
  private held = false;
  private waiters: Array<{ urgent: boolean; grant: () => void }> = [];
  constructor(private runFn: RunFn, private log: (m: string) => void = () => {}, private serial = false) {}

  private async acquire(urgent = false): Promise<() => void> {
    if (!this.serial) return () => {};
    if (!this.held) { this.held = true; return () => this.release(); }
    return new Promise<() => void>((resolve) => {
      const entry = { urgent, grant: () => resolve(() => this.release()) };
      if (urgent) {
        const at = this.waiters.findIndex((w) => !w.urgent);
        if (at < 0) this.waiters.push(entry); else this.waiters.splice(at, 0, entry);
      } else this.waiters.push(entry);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) { next.grant(); return; }
    this.held = false;
  }

  isBusy(lane: string): boolean {
    return this.active.has(lane);
  }

  /** The lanes that have been running longer than `limitMs`: a hung call (a gate, a model, a tool) holds its lane. */
  stuck(now: number, limitMs: number): Array<{ lane: string; since: number }> {
    const out: Array<{ lane: string; since: number }> = [];
    for (const [lane, since] of this.since) if (now - since >= limitMs) out.push({ lane, since });
    return out;
  }

  /**
   * Give a lane back without waiting for its hung run. The run's own `finally` will find the lane gone and release
   * nothing twice (see `released` below); what it does afterwards is logged by the daemon. A message that arrives now
   * starts a fresh run, which is the point: a stuck lane must not silence a conversation for ever.
   */
  abandon(lane: string, why: string): boolean {
    if (!this.active.has(lane)) return false;
    this.active.delete(lane);
    this.since.delete(lane);
    this.log(`lane ${lane}: abandoned (${why}); the hung run may still finish, its output is not waited for`);
    // The serial gate may be held by the hung run: hand it on so other lanes are not blocked behind it.
    this.release();
    return true;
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
    this.since.set(lane, Date.now());
    let released = false;
    const p = (async () => {
      let first = [item];
      const release = await this.acquire(opts.urgent === true);
      const once = () => { if (!released) { released = true; release(); } };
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
        // `abandon` may have taken the lane and released the gate already: releasing twice would let two runs in.
        if (this.active.get(lane) === box) { this.active.delete(lane); this.since.delete(lane); }
        once();
      }
    })().finally(() => this.running.delete(p));
    this.running.add(p);
    return "started";
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }
}
