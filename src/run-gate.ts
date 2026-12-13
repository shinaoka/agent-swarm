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
  /** Items held for the interval: the lane they belong to and when they came, so the oldest is sent first. */
  private held: Array<{ lane: string; item: unknown; urgent?: boolean }> = [];
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private o: GateOptions) {}

  /** Mark a run as started now: the interval counts from here. */
  noteStart(at = this.o.now()): void { this.lastStart = at; }

  /** The wait before a run may start: 0 means now. An urgent item (the owner) never waits. */
  delay(urgent = false): number {
    if (urgent) return 0;
    const iv = this.o.intervalMs();
    if (!(iv > 0) || !this.lastStart) return 0;
    return Math.max(0, this.lastStart + iv - this.o.now());
  }

  /** Hold an item for later, and call `send` when the interval allows it. The held items go in the order they came. */
  hold(lane: string, item: unknown, send: (lane: string, item: unknown) => void, urgent = false): void {
    this.held.push({ lane, item, urgent });
    if (this.timer) return;
    const wait = Math.max(1, this.delay(urgent));
    const lanes = [...new Set(this.held.map((h) => h.lane))].join(", ");
    this.o.log?.(`run gate: ${this.held.length} wake(s) held for ${Math.round(wait / 1000)}s of a ${Math.round(this.o.intervalMs() / 1000)}s interval (${lanes})`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const batch = this.held.splice(0);
      // The first starts the run; the rest arrive in it, because the lane's inbox takes them between steps.
      for (const h of batch) send(h.lane, h.item);
    }, wait);
    this.timer.unref?.();
  }

  /** Stop the timer (shutdown, or a test). */
  stop(): void { if (this.timer) { clearTimeout(this.timer); this.timer = undefined; } }
  /** What is held, for a test and for the log line. */
  heldCount(): number { return this.held.length; }
}
