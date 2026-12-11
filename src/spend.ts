import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JsonState, SpendData } from "./state.js";
import { Clock, dateOf, ensureDir, writeJson } from "./util.js";

/** A refused model run, and which budget refused it: the agent's own or the project's. */
export interface Refusal {
  scope: "agent" | "project";
  /** Says which budget and its limit, e.g. `lead-docs reached its daily cost limit (20)`. */
  message: string;
}

/** Where agents of one project publish what they spent, so the project's ceiling can add it up. One file per agent: no two processes write the same file. */
export interface SharedSpend {
  /** The project's state directory, the same for the superagent and every lead. */
  dir: string;
  /** `superagent` or `lead-<id>`. */
  agent: string;
}

/** What one agent has spent today: model cost over all its runs, and subagents started per thread. Resets when the UTC day changes. */
export class Spend {
  /** `onError` receives a failure to publish the cost to the project; the cost is saved locally before that, so the run goes on. */
  constructor(private state: JsonState<SpendData>, private clock: Clock, private shared?: SharedSpend, private onError: (msg: string) => void = (m) => console.error(m), private name?: string) {}

  /** Who is named in a refusal: the agent's id (`superagent`, `lead-<id>`), or "this agent" when it runs without a project. */
  private get who(): string { return this.name ?? this.shared?.agent ?? "this agent"; }

  private today(): SpendData {
    const v = this.state.value;
    const day = dateOf(this.clock());
    if (v.day !== day) { v.day = day; v.cost = 0; v.notified = false; v.projectNotified = false; v.subagents = {}; }
    return v;
  }

  add(cost: number): void {
    if (!(cost > 0)) return;
    const v = this.today();
    v.cost += cost;
    this.state.save();
    if (this.shared) {
      try {
        ensureDir(join(this.shared.dir, "spend"));
        writeJson(join(this.shared.dir, "spend", `${this.shared.agent}.json`), { day: v.day, cost: v.cost });
      } catch (e) { this.onError(`could not publish ${this.shared.agent}'s cost to the project: ${e}`); }
    }
  }

  get cost(): number { return this.today().cost; }

  /** Today's cost of every agent of the project, this one included. Files of other days count nothing. */
  get projectCost(): number {
    const own = this.cost;
    if (!this.shared) return own;
    const day = dateOf(this.clock());
    const dir = join(this.shared.dir, "spend");
    let sum = own;
    if (!existsSync(dir)) return sum;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json") || f === `${this.shared.agent}.json`) continue;
      try {
        const o = JSON.parse(readFileSync(join(dir, f), "utf8"));
        if (o.day === day && Number.isFinite(o.cost)) sum += o.cost;
      } catch { /* a file being replaced: counted at the next check */ }
    }
    return sum;
  }

  /** True once today's cost has reached `limit`. */
  /** A limit of 0 means no ceiling: the owner removed it (2026-12-09), and `cost >= 0` would otherwise block every run. */
  reached(limit: number): boolean { return limit > 0 && this.cost >= limit; }

  /**
   * The budget that forbids a new model run, or undefined. `projectLimit` absent means no project ceiling (not zero).
   * The agent's own budget is named first when both are reached.
   */
  refusal(limit: number, projectLimit?: number): Refusal | undefined {
    if (this.reached(limit)) return { scope: "agent", message: `${this.who} reached its daily cost limit (${limit})` };
    if (projectLimit !== undefined && projectLimit > 0 && this.projectCost >= projectLimit) return { scope: "project", message: `the project's daily cost ceiling (${projectLimit}) is reached` };
    return undefined;
  }

  /** True the first time it is called on a day after the agent's own ceiling was reached; the owner is told then. */
  firstNotice(): boolean {
    const v = this.today();
    if (v.notified) return false;
    v.notified = true;
    this.state.save();
    return true;
  }

  /** Take the notice back after the owner could not be told, so a later attempt may tell. */
  releaseNotice(): void {
    this.today().notified = false;
    this.state.save();
  }

  private projectMarker(): string { return join(this.shared!.dir, "spend", `project-notified-${dateOf(this.clock())}`); }

  /**
   * True for exactly one agent per day, over all of the project's agents: that one tells the owner the project ceiling was reached.
   * Only "the marker exists" (EEXIST) means another agent won; any other failure is thrown.
   */
  firstProjectNotice(): boolean {
    if (!this.shared) {
      const v = this.today();
      if (v.projectNotified) return false;
      v.projectNotified = true;
      this.state.save();
      return true;
    }
    // ensureDir is outside the EEXIST test: mkdir also says EEXIST when a file is in the way, and that is not "someone else won".
    ensureDir(join(this.shared.dir, "spend"));
    try {
      writeFileSync(this.projectMarker(), "", { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
  }

  /** Take the project notice back after the owner could not be told: the next agent to meet the ceiling tells them. */
  releaseProjectNotice(): void {
    if (!this.shared) { this.today().projectNotified = false; this.state.save(); return; }
    rmSync(this.projectMarker(), { force: true });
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

  /**
   * Give a subagent slot back: the run it was taken for produced nothing and was abandoned, and holding its slot would
   * block the replacement that the same thread needs (issue #109: three dead reviewers held a thread's whole daily
   * budget, and the reviews had to be re-raised as workers instead).
   */
  releaseSubagent(thread: string | undefined): void {
    const v = this.today();
    const k = thread ?? "system";
    const n = v.subagents[k] ?? 0;
    if (n <= 0) return;
    v.subagents[k] = n - 1;
    this.state.save();
  }
}
