import { JsonState, SpendData } from "./state.js";
import { Clock, dateOf } from "./util.js";

/** What the program has spent today: model cost over all runs, and subagents started per thread. Resets when the UTC day changes. */
export class Spend {
  constructor(private state: JsonState<SpendData>, private clock: Clock) {}

  private today(): SpendData {
    const v = this.state.value;
    const day = dateOf(this.clock());
    if (v.day !== day) { v.day = day; v.cost = 0; v.notified = false; v.subagents = {}; }
    return v;
  }

  add(cost: number): void {
    if (!(cost > 0)) return;
    this.today().cost += cost;
    this.state.save();
  }

  get cost(): number { return this.today().cost; }

  /** True once today's cost has reached `limit`. */
  reached(limit: number): boolean { return this.cost >= limit; }

  /** True the first time it is called on a day after the ceiling was reached; the owner is told then. */
  firstNotice(): boolean {
    const v = this.today();
    if (v.notified) return false;
    v.notified = true;
    this.state.save();
    return true;
  }

  /** Count one subagent for the thread; false (and no count) when the thread is at `limit` today. */
  takeSubagent(thread: string | undefined, limit: number): boolean {
    const v = this.today();
    const k = thread ?? "system";
    if ((v.subagents[k] ?? 0) >= limit) return false;
    v.subagents[k] = (v.subagents[k] ?? 0) + 1;
    this.state.save();
    return true;
  }
}
