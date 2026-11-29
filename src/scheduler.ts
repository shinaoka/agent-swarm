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
  runGate: GateRunner;
  /** True when the job's lane already has a run: the fire is skipped. */
  busy: (jobId: string) => boolean;
  /** Start a run in the job's lane. */
  start: (req: JobRunRequest) => void;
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
      const next = nextAfter(j.schedule, last);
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
    const res = await this.d.runGate(j.gate!);
    if (res.code !== 0) {
      st.failures++;
      memory.saveGateOutput(j.id, `exit ${res.code}\n${res.out}\n`, "failed");
      this.d.state.save();
      // Reported when the same gate has failed three times in a row (and again every third time).
      if (st.failures % 3 === 0) {
        this.d.start({ job: j, backfill, text: `The gate of job "${j.id}" has failed ${st.failures} times in a row. Last failure: exit ${res.code}\n${res.out}` });
      }
      return;
    }
    st.failures = 0;
    this.d.state.save();
    const prev = memory.lastGateOutput(j.id);
    const changed = prev !== res.out;
    if (changed) memory.saveGateOutput(j.id, res.out);
    if (!changed && j.report === "on-change") return; // nothing changed: no model is called
    const body = prev === undefined ? `First observation of this gate. Output:\n${res.out}` : changed ? `Changed since the last observation:\n${lineDiff(prev, res.out)}` : "No change since the last observation.";
    this.d.start({ job: j, backfill, text: `${j.prompt}\n\n${backfill ? "(This is a catch-up run: the scheduled time passed while the program was not running.)\n\n" : ""}${body}` });
  }
}
