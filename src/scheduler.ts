import { nextAfter, parseCron } from "./cron.js";
import { GateRunner } from "./gates/run.js";
import { Memory } from "./memory.js";
import { JsonState, JobData } from "./state.js";
import { Clock, iso, lineDiff } from "./util.js";

export interface Job {
  id: string;
  schedule: string;
  /** Gate command, for jobs the program runs a script for. */
  gate?: string;
  /** A script that shapes the gate's output (stdin) before the subagent or the owner reads it (stdout). */
  prepare?: string;
  /** A subagent role that reads the changed output instead of the owner. */
  subagent?: string;
  /** Who owns the job: `superagent` or `lead:<id>`. Each program runs only its own. */
  owner?: string;
  prompt: string;
  report: "on-change" | "always";
  /** Built-in jobs (stall check, digest) run their own function instead of a gate. */
  internal?: () => Promise<void>;
}

export interface JobRunRequest { job: Job; text: string; backfill: boolean }

export interface SchedulerDeps {
  memory: Memory;
  state: JsonState<JobData>;
  clock: Clock;
  /** The project's IANA zone: the cron fields are wall-clock there, not on the machine. */
  timezone?: () => string;
  runGate: GateRunner;
  /** True when the job's lane already has a run: the fire is skipped. */
  busy: (jobId: string) => boolean;
  /** Start a run in the job's lane. */
  start: (req: JobRunRequest) => void;
  /** Start the job's subagent with the task text; resolves when it is started (refused: rejects). Only for jobs with `subagent`. */
  startSubagent?: (req: JobRunRequest) => Promise<unknown>;
  log?: (msg: string) => void;
}

/** The program's own cron. One place knows every job; missed jobs run once at start. */
export class Scheduler {
  private jobs: Job[] = [];
  constructor(private d: SchedulerDeps) {}

  setJobs(jobs: Job[]): void {
    for (const j of jobs) parseCron(j.schedule); // fail early on a bad schedule
    this.jobs = jobs;
    const now = iso(this.d.clock());
    for (const j of jobs) this.d.state.value.jobs[j.id] ??= { lastFire: now, failures: 0 };
    this.d.state.save();
  }

  /** At start: each job whose time passed while we were down runs once, flagged as backfill. */
  async catchUp(): Promise<string[]> {
    return this.fireDue(true);
  }

  async tick(): Promise<string[]> {
    return this.fireDue(false);
  }

  private async fireDue(backfill: boolean): Promise<string[]> {
    const now = this.d.clock();
    const fired: string[] = [];
    for (const j of this.jobs) {
      const st = this.d.state.value.jobs[j.id];
      const last = st.lastFire ? new Date(st.lastFire) : now;
      const next = nextAfter(j.schedule, last, this.d.timezone?.() ?? "UTC");
      if (!next || next > now) continue;
      // However many times it was missed, it runs once.
      st.lastFire = iso(now);
      this.d.state.save();
      fired.push(j.id);
      await this.fire(j, backfill && now.getTime() - next.getTime() > 90_000);
    }
    return fired;
  }

  async fire(j: Job, backfill = false): Promise<void> {
    const { memory } = this.d;
    if (j.internal) return j.internal();
    if (this.d.busy(j.id)) {
      this.d.log?.(`job ${j.id}: previous run still going, skipped`);
      return;
    }
    const st = this.d.state.value.jobs[j.id];
    const fail = (why: string, out: string) => {
      st.failures++;
      memory.saveGateOutput(j.id, `${why}\n${out}\n`, "failed");
      this.d.state.save();
      // Reported when the same gate has failed three times in a row (and again every third time).
      if (st.failures % 3 === 0) {
        this.d.start({ job: j, backfill, text: `The gate of job "${j.id}" has failed ${st.failures} times in a row. Last failure: ${why}\n${out}` });
      }
    };
    const res = await this.d.runGate(j.gate!);
    if (res.code !== 0) return fail(`exit ${res.code}`, res.out);
    const prev = memory.lastGateOutput(j.id);
    const changed = prev !== res.out;
    if (!changed && j.report === "on-change") { st.failures = 0; this.d.state.save(); return; } // nothing changed: no model is called
    // What the reader gets: the difference, or what `prepare` makes of the whole output. A failing prepare is a failing gate.
    let body: string;
    if (j.prepare) {
      const p = await this.d.runGate(j.prepare, { stdin: res.out });
      if (p.code !== 0) return fail(`prepare exit ${p.code}`, p.out);
      body = `${changed ? "Changed since the last observation, prepared" : "No change since the last observation, prepared"}:\n${p.out}`;
    } else {
      body = prev === undefined ? `First observation of this gate. Output:\n${res.out}` : changed ? `Changed since the last observation:\n${lineDiff(prev, res.out)}` : "No change since the last observation.";
    }
    const req = { job: j, backfill, text: `${j.prompt}\n\n${backfill ? "(This is a catch-up run: the scheduled time passed while the program was not running.)\n\n" : ""}${body}` };
    if (j.subagent) {
      // Nothing to read: the output was emptied (the last idle PR was merged). The subagent is not woken for it.
      if (changed && !res.out.trim()) { memory.saveGateOutput(j.id, res.out); st.failures = 0; this.d.state.save(); return; }
      if (!this.d.startSubagent) throw new Error(`job ${j.id} names a subagent but this program cannot start one`);
      // Started before the output is kept: a refused start (budget, daily cap) is tried again at the next fire.
      try { await this.d.startSubagent(req); } catch (e) { return fail("subagent not started", (e as Error).message); }
    } else if (changed || j.report === "always") {
      this.d.start(req);
    }
    st.failures = 0;
    this.d.state.save();
    if (changed) memory.saveGateOutput(j.id, res.out);
  }
}
