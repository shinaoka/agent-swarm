import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LoadedConfig, ScheduleJob } from "./config.js";
import { minGapMinutes, nextAfter, parseCron } from "./cron.js";
import { formatIn } from "./time.js";
import { GateRef, SCRIPT_NAME, parseGateRef, reposArg } from "./gates/ref.js";
import { Memory } from "./memory.js";
import { Clock, readJsonl } from "./util.js";

/** Where an agent's own schedules are kept, append-only, in its memory (so `git log` shows who made what). */
export const SCHEDULE_EVENTS = "schedules/events.jsonl";
/** At least this long between two runs of an agent-made job. */
export const MIN_INTERVAL_MINUTES = 10;
/** The largest script an agent may store. */
export const MAX_SCRIPT_BYTES = 64 * 1024;
/** Ids the program's own jobs use. */
const INTERNAL_IDS = ["stall-check", "digest", "scratch-cleanup"];
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface JobInput { id: string; name?: string; schedule: string; gate: string; prepare?: string; subagent?: string; prompt: string; report?: string }

interface JobBody { name: string; schedule: string; gate: string; prepare?: string; subagent?: string; prompt: string; report: "on-change" | "always" }
export type ScheduleEvent =
  | { op: "add"; id: string; time: string; by: string; job: JobBody }
  | { op: "remove"; id: string; time: string; by: string };

export const sha256Hex = (t: string | Buffer): string => createHash("sha256").update(t).digest("hex");

export interface ScheduleBookOptions {
  memory: Memory;
  clock: Clock;
  /** Who the jobs belong to: `superagent` or `lead:<id>`. */
  agent: string;
  cfg: () => LoadedConfig;
  /** The repositories this agent's jobs may target: the project's for the superagent, a lead's own for a lead. */
  repos: () => string[];
  /** Called after a job was added or removed, so the scheduler picks it up. */
  onChange?: () => void;
  log?: (m: string) => void;
}

/**
 * The schedules an agent made itself. Every change is an event appended to `schedules/events.jsonl` of its memory; the
 * active set is derived from the events and merged with the configuration's jobs by the program. Configuration jobs
 * are not here and cannot be changed from here. Every refusal is a thrown error that says why.
 */
export class ScheduleBook {
  constructor(private o: ScheduleBookOptions) {}

  get agent(): string { return this.o.agent; }

  events(): ScheduleEvent[] {
    return readJsonl<ScheduleEvent>(this.o.memory.path(SCHEDULE_EVENTS), { repair: false });
  }

  /** The active jobs, in order of creation. A job whose stored form no longer passes the timing rules is left out (and logged). */
  active(): ScheduleJob[] {
    const live = new Map<string, JobBody>();
    for (const e of this.events()) {
      if (e.op === "add") live.set(e.id, e.job);
      else live.delete(e.id);
    }
    const out: ScheduleJob[] = [];
    for (const [id, j] of live) {
      try {
        parseCron(j.schedule);
        if (minGapMinutes(j.schedule) < MIN_INTERVAL_MINUTES) throw new Error(`runs more often than every ${MIN_INTERVAL_MINUTES} minutes`);
      } catch (e) {
        this.o.log?.(`agent schedule ${id}: not run: ${(e as Error).message}`);
        continue;
      }
      out.push({ id, name: j.name, owner: this.o.agent, schedule: j.schedule, gate: j.gate, ...(j.prepare ? { prepare: j.prepare } : {}), ...(j.subagent ? { subagent: j.subagent } : {}), prompt: j.prompt, report: j.report });
    }
    return out;
  }

  /** The ids the configuration and the program already use. */
  private reserved(): string[] {
    return [...this.o.cfg().schedules.map((s) => s.id), ...INTERNAL_IDS];
  }

  /** One script reference: well formed, pinned, existing, and aimed at this agent's own repositories. */
  private checkRef(what: "gate" | "prepare", spec: string): void {
    let ref: GateRef;
    try { ref = parseGateRef(spec); } catch (e) { throw new Error(`refused: ${what}: ${(e as Error).message}`); }
    const own = this.o.repos();
    const ownList = `${this.o.agent} may use ${own.join(", ") || "no repository"}`;
    if (ref.kind === "framework") {
      const repos = reposArg(ref.args);
      if (!repos.length) throw new Error(`refused: ${what} ${ref.name} needs --repos`);
      for (const r of repos) if (!own.includes(r)) throw new Error(`refused: ${what} ${ref.name} names ${r}, which is not one of this agent's repositories (${ownList})`);
    } else if (ref.kind === "config") {
      if (!existsSync(join(this.o.cfg().dir, "gates", ref.name))) throw new Error(`refused: ${what} ${ref.name}: not a framework gate and not in the configuration's gates/`);
    } else if (ref.kind === "memory") {
      const f = this.o.memory.path(`scripts/${ref.name}`);
      if (!existsSync(f)) throw new Error(`refused: ${what}: no script ${ref.name} in memory; write it with script_write first`);
      const actual = sha256Hex(readFileSync(f));
      if (actual !== ref.hash) throw new Error(`refused: ${what}: script ${ref.name} is ${actual}, not ${ref.hash}; use script:${ref.name}#${actual} if that is the one you mean`);
    } else if (!own.includes(ref.repo)) {
      throw new Error(`refused: ${what} reads ${ref.repo}, which is not one of this agent's repositories (${ownList})`);
    }
  }

  /** Everything that can be refused about a new or changed job. Returns the job and whether it is new or changes one. */
  check(a: JobInput): { job: ScheduleJob; change: "added" | "changed" | "unchanged"; previous?: ScheduleJob } {
    const cfg = this.o.cfg();
    if (!ID.test(a.id)) throw new Error(`refused: id must be lower-case letters, digits and dashes (at most 40): ${a.id}`);
    if (this.reserved().includes(a.id)) throw new Error(`refused: ${a.id} is a job of the configuration (or of the program); agents do not change those`);
    try { parseCron(a.schedule); } catch (e) { throw new Error(`refused: ${(e as Error).message}`); }
    const gap = minGapMinutes(a.schedule);
    if (gap < MIN_INTERVAL_MINUTES) throw new Error(`refused: "${a.schedule}" can run ${gap} minutes after its last run; the least is ${MIN_INTERVAL_MINUTES} minutes`);
    if (!a.prompt?.trim()) throw new Error("refused: a job needs a prompt");
    if (a.report !== undefined && a.report !== "on-change" && a.report !== "always") throw new Error('refused: report is "on-change" or "always"');
    this.checkRef("gate", a.gate);
    if (a.prepare) this.checkRef("prepare", a.prepare);
    if (a.subagent) {
      const role = cfg.subagents[a.subagent];
      if (!role) throw new Error(`refused: no subagent role ${a.subagent} (defined: ${Object.keys(cfg.subagents).join(", ") || "none"})`);
      if (role.result !== "text") throw new Error(`refused: role ${a.subagent} returns a review, which needs a PR; a job needs a role whose result is "text"`);
    }
    const mine = this.active();
    const previous = mine.find((j) => j.id === a.id);
    const max = cfg.project.schedules.maxPerAgent;
    if (!previous && mine.length >= max) throw new Error(`refused: ${this.o.agent} already has ${mine.length} schedules (the most is ${max}); remove one first`);
    const job: ScheduleJob = { id: a.id, name: a.name?.trim() || a.id, owner: this.o.agent, schedule: a.schedule.trim(), gate: a.gate.trim(), ...(a.prepare ? { prepare: a.prepare.trim() } : {}), ...(a.subagent ? { subagent: a.subagent } : {}), prompt: a.prompt, report: a.report === "always" ? "always" : "on-change" };
    // The same job re-said is not a change: nothing is stored and the owner is not told again.
    const canonical = (j: ScheduleJob) => JSON.stringify({ id: j.id, name: j.name, schedule: j.schedule, gate: j.gate, prepare: j.prepare ?? null, subagent: j.subagent ?? null, prompt: j.prompt, report: j.report ?? "on-change" });
    const same = previous && canonical(job) === canonical(previous);
    return { job, change: same ? "unchanged" : previous ? "changed" : "added", previous };
  }

  /** Record a job (after `check`, and after the owner was told). */
  add(job: ScheduleJob): void {
    const { id, name, schedule, gate, prepare, subagent, prompt, report } = job;
    this.o.memory.appendJsonl(SCHEDULE_EVENTS, { op: "add", id, time: this.o.clock().toISOString(), by: this.o.agent, job: { name, schedule, gate, ...(prepare ? { prepare } : {}), ...(subagent ? { subagent } : {}), prompt, report } } satisfies ScheduleEvent);
    this.o.onChange?.();
  }

  /** The job to remove: refuses a job of the configuration, and one that is not there. */
  checkRemove(id: string): ScheduleJob {
    if (this.reserved().includes(id)) throw new Error(`refused: ${id} is a job of the configuration (or of the program); only the owner removes it, by changing the configuration`);
    const j = this.active().find((x) => x.id === id);
    if (!j) throw new Error(`no schedule ${id} of ${this.o.agent} (it has: ${this.active().map((x) => x.id).join(", ") || "none"})`);
    return j;
  }

  remove(id: string): void {
    this.o.memory.appendJsonl(SCHEDULE_EVENTS, { op: "remove", id, time: this.o.clock().toISOString(), by: this.o.agent } satisfies ScheduleEvent);
    this.o.onChange?.();
  }

  // ---- scripts ---------------------------------------------------------------------

  /** The hash of a stored script, or undefined when there is none. */
  scriptHash(name: string): string | undefined {
    const f = this.o.memory.path(`scripts/${name}`);
    return existsSync(f) ? sha256Hex(readFileSync(f)) : undefined;
  }

  /** What `script_write` would do: refusals, and the hash the text will have. */
  checkScript(name: string, content: string): { hash: string; previous?: string } {
    if (!SCRIPT_NAME.test(name)) throw new Error(`refused: not a script name (letters, digits, . _ -; one path component): ${name}`);
    if (Buffer.byteLength(content) > MAX_SCRIPT_BYTES) throw new Error(`refused: a script is at most ${MAX_SCRIPT_BYTES} bytes`);
    if (!content.startsWith("#!")) throw new Error("refused: a script starts with an interpreter line (#!/bin/sh, #!/usr/bin/env python3, ...)");
    return { hash: sha256Hex(content), previous: this.scriptHash(name) };
  }

  writeScript(name: string, content: string): void {
    const f = this.o.memory.path(`scripts/${name}`);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content);
  }

  /** When the next run of a schedule is, for the answer to the agent. */
  nextRun(schedule: string): string {
    const next = nextAfter(schedule, this.o.clock(), this.o.cfg().project.timezone);
    return next ? formatIn(next.getTime(), this.o.cfg().project.timezone) : "never";
  }
}
