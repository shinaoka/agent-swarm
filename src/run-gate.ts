/**
 * Two levers on how often a run happens and how much it may spend (issue #126). Both are about *what wakes an agent*, never
 * about answering the owner: a silent agent that has spent its budget still answers the person who asked.
 *
 * - `RunGate`: an agent starts no run within `intervalMs` of its last one. Events that arrive in the window wait and are read
 *   together by the next run, which is exactly what the interval is for. The owner's own messages skip the gate.
 * - `stage`: the day's spend against the agent's budget gives a stage (0, 60, 80, 100). Each stage narrows what may wake the
 *   agent; the budget never stops the owner's answer. The stages are of the *spend*, so a quiet day never narrows anything.
 */
export type Stage = 0 | 60 | 80 | 100;

/** The stage for today's spend. `budget <= 0` disables the narrowing (a big number behaves the same way). */
export function stage(spent: number, budget: number): Stage {
  if (!(budget > 0)) return 0;
  const pct = (spent / budget) * 100;
  return pct >= 100 ? 100 : pct >= 80 ? 80 : pct >= 60 ? 60 : 0;
}
/** What kind of wake it is: who asked, and what it would cost to answer. */
export type WakeKind = "owner" | "reply" | "agent" | "worker" | "step" | "dispatch" | "stall" | "digest" | "patrol" | "schedule";

/**
 * May a wake of this kind start a run at `s`? The owner and a direct reply always may; a schedule, a patrol, a stall report and
 * a digest are the ones that stop first, because nothing is waiting for them.
 */
export function mayWake(kind: WakeKind, s: Stage): boolean {
  if (kind === "owner" || kind === "reply") return true;
  if (s >= 100) return false;
  // Above 80% the program's own decisions and a worker that ended still matter; another agent's message and a step becoming
  // ready wait for the next day (#121, #127).
  if (s >= 80) return kind === "worker" || kind === "dispatch";
  if (s >= 60) return kind !== "digest" && kind !== "patrol" && kind !== "schedule";
  return true;
}

/**
 * At the last stage the day's budget is spent, and the swarm must not freeze: one **program** wake an hour still goes through,
 * so dispatch and a worker that ended keep moving slowly, while the digest, the patrols and the agent-to-agent chatter wait for
 * tomorrow. The owner and a direct reply are never treated as a program wake (#126: a flat cap that silenced the owner was
 * removed on 2026-12-09, and this must not reintroduce it).
 */
export function trickleAllowed(kind: WakeKind, s: Stage, sinceLastProgramMs: number, trickleMs: number): boolean {
  if (kind === "owner" || kind === "reply") return true;
  if (s < 100) return mayWake(kind, s);
  return sinceLastProgramMs >= trickleMs;
}

export interface GateOptions {
  /** The least time between two runs of this agent. 0 disables the gate. */
  intervalMs: () => number;
  now: () => number;
  log?: (m: string) => void;
}

/**
 * The minimum interval between runs, per agent. `note()` is called when a run actually starts (the caller knows), so the gate
 * measures from the start of the previous run — a long run does not let two runs start at once.
 */
export class RunGate {
  private lastStart = 0;
  /** When a program wake (not the owner's) last started a run: the trickle at the last stage counts from here. */
  private lastProgram = 0;
  /** Items held for the interval: the lane they belong to and when they came, so the oldest is sent first. */
  private held: Array<{ lane: string; item: unknown; urgent?: boolean; send?: (batch: Array<{ lane: string; item: unknown }>) => void; wake?: () => void }> = [];
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private o: GateOptions) {}

  /** Mark a run as started now: the interval counts from here. */
  noteStart(at = this.o.now()): void { this.lastStart = at; }
  /** Mark a program wake's run: the trickle at the last stage counts from here. */
  noteProgram(at = this.o.now()): void { this.lastProgram = at; }
  /** How long since the last program run started (a trickle at the last stage). */
  sinceProgram(at = this.o.now()): number { return at - this.lastProgram; }

  /** The wait before a run may start: 0 means now. An urgent item (the owner) never waits. */
  delay(urgent = false): number {
    if (urgent) return 0;
    const iv = this.o.intervalMs();
    if (!(iv > 0) || !this.lastStart) return 0;
    return Math.max(0, this.lastStart + iv - this.o.now());
  }

  /**
   * Hold an item for later. When the interval allows, the whole batch goes to **one** run: `sendBatch` receives every held
   * item and starts a single run that reads them together. Sending them one per lane was the bug of #127's follow-up — wakes
   * from six threads cost six runs, only bunched together.
   */
  hold(lane: string, item: unknown, sendBatch: (batch: Array<{ lane: string; item: unknown }>) => void, urgent = false): void {
    this.enqueue({ lane, item, urgent, send: sendBatch });
  }

  /**
   * Hold a **program wake** (dispatch, worker event, stall, patrol, step ...), #175. It is not a message for a batch: at
   * the flush each held wake runs its own closure (the caller's gate has already allowed it), and no wake is folded into
   * another wake's message batch. The batch redesign of #127 called only the first held item's callback with the whole
   * list, so a dispatch wake held behind a colleague's message lost its run — it appeared as an empty `- dispatch :` line
   * in a job:batch run that has no worker_spawn/dispatch_answer, and the requests stayed pending.
   */
  holdWake(kind: WakeKind, run: () => void, urgent = false): void {
    this.enqueue({ lane: kind, item: kind, urgent, wake: run });
  }

  private enqueue(e: { lane: string; item: unknown; urgent?: boolean; send?: (batch: Array<{ lane: string; item: unknown }>) => void; wake?: () => void }): void {
    this.held.push(e);
    if (this.timer) return;
    const wait = Math.max(1, this.delay(e.urgent));
    const lanes = [...new Set(this.held.map((h) => h.lane))].join(", ");
    this.o.log?.(`run gate: ${this.held.length} wake(s) held for ${Math.round(wait / 1000)}s of ${Math.round(this.o.intervalMs() / 1000)}s interval (${lanes})`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const batch = this.held.splice(0);
      const items = batch.filter((h) => h.send).map((h) => ({ lane: h.lane, item: h.item }));
      const send = batch.find((h) => h.send)?.send;
      if (items.length && send) {
        try { send(items); } catch (e) { this.o.log?.(`run gate: the held batch failed: ${(e as Error).message}`); }
      }
      for (const h of batch) if (h.wake) {
        try { h.wake(); } catch (e) { this.o.log?.(`run gate: a held wake failed: ${(e as Error).message}`); }
      }
    }, wait);
    this.timer.unref?.();
  }

  /** Stop the timer (shutdown, or a test). */
  stop(): void { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; } }
  /** What is held, for a test and for the log line. */
  heldCount(): number { return this.held.length; }
}
