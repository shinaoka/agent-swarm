import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "./ledger.js";
import { StallItem } from "./stall.js";
import { Step } from "./types.js";

/**
 * #279: the program checks what a waiting step waits for, without a model. Three kinds, each a finding with a key through
 * the same deduper as `request_gone`:
 *   1. `job_ended` — the measurement job ids in `handle.jobs` have left the queue (or one can never start);
 *   2. `published` — the crate@version in `handle.package` is on crates.io (a `needs_owner` step for it is closed);
 *   3. `bench_idle` — the measurement host has been empty for ten minutes while some lead's step waits for a measurement.
 * A reading that cannot be made is `unknown` with the time of the last good one, and wakes nobody.
 */
export const BENCH_SNAPSHOT_FILE = "bench-queue.json";

/**
 * While a running job uses all cores, the probe is skipped — but only for this long: every measurement job on evo2 is
 * exclusive (16 of 16 cores), so skipping until the queue changes would freeze the snapshot and the job's end would
 * never be seen (measured 2027-01-01: a snapshot ten hours old). The queue read is the one short connection the work
 * rules allow on the host; this only keeps it to one per tick.
 */
export const FULL_CORE_RECHECK_MS = 10 * 60_000;

/** #279: skip the probe while a running job uses all cores, unless the last good reading is already old. */
export function shouldSkipBenchProbe(prev: BenchSnapshot | undefined, now: Date): boolean {
  if (!prev?.ok || !prev.cores) return false;
  if (!(now.getTime() - Date.parse(prev.at) < FULL_CORE_RECHECK_MS)) return false;
  return Object.values(prev.jobs ?? {}).some((j) => j.state === "running" && (j.cpus ?? 0) >= prev.cores!);
}

export interface BenchJob {
  state: "pending" | "running";
  /** squeue's reason (a pending job's `%r`), e.g. `DependencyNeverSatisfied` or `Priority` */
  reason?: string;
  cpus?: number;
  name?: string;
  seenAt: string;
}

export interface BenchSnapshot {
  /** time of the last good reading (a failed reading keeps it and sets ok: false) */
  at: string;
  host?: string;
  /** false: the last reading could not be made — shown as unknown, never as the old queue */
  ok: boolean;
  error?: string;
  /** the host's cores, when it was read: no connection is made while a running job uses all of them */
  cores?: number;
  /** jobs in the queue at the reading, by id */
  jobs: Record<string, BenchJob>;
  /** jobs seen in the queue before and gone now: when they last were seen (the end is between that and the reading) */
  ended: Record<string, { lastSeen: string; firstMissed: string; name?: string }>;
  /** when the queue last became (and stayed) empty */
  emptySince?: string;
}

export function readBenchSnapshot(dir: string | undefined): BenchSnapshot | undefined {
  if (!dir) return undefined;
  try {
    const s = JSON.parse(readFileSync(join(dir, BENCH_SNAPSHOT_FILE), "utf8")) as BenchSnapshot;
    if (!s || typeof s.jobs !== "object" || typeof s.ended !== "object") return undefined;
    return s;
  } catch { return undefined; }
}

export function writeBenchSnapshot(dir: string | undefined, s: BenchSnapshot): void {
  if (!dir) return;
  try { writeFileSync(join(dir, BENCH_SNAPSHOT_FILE), JSON.stringify(s) + "\n"); } catch { /* best effort */ }
}

/** The measurement job ids a step waits for (`handle.jobs`: a list, or a comma/space separated string). */
export function jobIdsOf(step: Step): string[] {
  const v: unknown = step.handle?.jobs;
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  if (typeof v === "number") return [String(v)];
  return [];
}

/** The `crate@version` a step waits for (`handle.package`). */
export function packageOf(step: Step): { crate: string; version: string } | undefined {
  const v: unknown = step.handle?.package;
  if (typeof v !== "string") return undefined;
  const m = /^([A-Za-z0-9_.-]+)@([^\s]+)$/.exec(v.trim());
  return m ? { crate: m[1], version: m[2] } : undefined;
}

/**
 * #279 (1): a `waiting` step whose measurement jobs have all left the queue, or one of which can never start. The queue
 * is read from the shared snapshot (written once per tick by the superagent). An unreadable or stale reading is unknown:
 * no finding and no wake. The key names the job states, so a new state wakes once.
 */
export function jobEndedWaits(ledger: Ledger, snap: BenchSnapshot | undefined, now: Date): StallItem[] {
  if (!snap || !snap.ok) return [];
  const out: StallItem[] = [];
  const threadOf = (s: Step) => ledger.plan(s.plan)?.thread;
  for (const s of ledger.steps()) {
    if (s.state !== "waiting") continue;
    const ids = jobIdsOf(s);
    if (!ids.length) continue;
    const parts: string[] = [];
    let gone = 0;
    let never = false;
    for (const id of ids) {
      const j = snap.jobs[id];
      if (j) {
        if (j.reason && /DependencyNeverSatisfied/i.test(j.reason)) { never = true; parts.push(`job ${id}: can never start (${j.reason})`); }
        else parts.push(`job ${id}: ${j.state}${j.reason && j.reason !== "(null)" ? ` (${j.reason})` : ""}`);
        continue;
      }
      const e = snap.ended[id];
      if (e) { gone++; parts.push(`job ${id}: left the queue (last seen ${e.lastSeen}, missed by ${e.firstMissed})`); }
      else parts.push(`job ${id}: unknown (never seen in the queue; read at ${snap.at})`);
    }
    if (!(gone === ids.length || never)) continue;
    out.push({
      kind: "job_ended", id: s.id, thread: threadOf(s), key: `job_ended:${s.id}:${ids.join(",")}:${parts.join("|")}`,
      detail: `${s.id} ${s.title}: measurement job(s) ${ids.join(", ")} — ${parts.join("; ")} (queue read at ${snap.at}${snap.host ? ` on ${snap.host}` : ""}) — harvest the result, or set the step waiting again with the next job`,
    });
  }
  return out;
}

/**
 * #279 (2): a step with `handle.package = "crate@version"` whose version is on crates.io. A `waiting` step gets a finding;
 * a `needs_owner` step for that publication is closed with this evidence. An unreadable registry is unknown: nothing.
 */
export async function publishedWaits(ledger: Ledger, packages: { published(registry: string, name: string, version: string): Promise<boolean> } | undefined, now: Date): Promise<{ findings: StallItem[]; settled: Step[] }> {
  const findings: StallItem[] = [];
  const settled: Step[] = [];
  if (!packages) return { findings, settled };
  for (const s of ledger.steps()) {
    if (s.state !== "waiting" && s.state !== "needs_owner") continue;
    const p = packageOf(s);
    if (!p) continue;
    let ok = false;
    try { ok = await packages.published("crates", p.crate, p.version); } catch { continue; }
    if (!ok) continue;
    if (s.state === "needs_owner") {
      settled.push(ledger.setState(s.id, "done", { actor: "program", evidence: `${p.crate} ${p.version} is on crates.io (read at ${now.toISOString()}): the publication the step waited for happened` }));
      continue;
    }
    findings.push({
      kind: "published", id: s.id, thread: ledger.plan(s.plan)?.thread, key: `published:${s.id}:${p.crate}@${p.version}`,
      detail: `${s.id} ${s.title}: ${p.crate} ${p.version} is on crates.io (read at ${now.toISOString()}) — move the step on`,
    });
  }
  return { findings, settled };
}

/**
 * #279 (3): the measurement host has been empty for ten minutes while a lead's step waits for a measurement (`waiting`
 * with job ids). Both sides hear it once per state: the lead that waits, and the lead that submits measurements (the
 * `[bench] lead`), who sees the waiting step named with what it is missing (its `waiting.on`, the job ids). The key
 * carries `emptySince`, so an unchanged wait does not wake again.
 */
export function benchIdleWaits(self: string, views: Array<{ scope: string; steps(): Step[] }>, snap: BenchSnapshot | undefined, bench: { lead?: string } | undefined, now: Date, emptyMs = 600_000): StallItem[] {
  if (!snap || !snap.ok || !snap.emptySince) return [];
  if (Object.keys(snap.jobs).length) return [];
  if (!(now.getTime() - Date.parse(snap.emptySince) >= emptyMs)) return [];
  const submitter = bench?.lead ? `lead:${bench.lead.replace(/^lead:/, "")}` : undefined;
  const waiting: Array<{ scope: string; s: Step }> = [];
  for (const v of views) {
    for (const s of v.steps()) {
      if (s.state !== "waiting") continue;
      if (!jobIdsOf(s).length) continue;
      waiting.push({ scope: v.scope, s });
    }
  }
  if (!waiting.length) return [];
  const out: StallItem[] = [];
  for (const w of waiting) {
    const other = `waiting step ${w.scope.replace(/^lead:/, "lead ")} ${w.s.id} "${w.s.title}" waits for measurement job(s) ${jobIdsOf(w.s).join(", ")}${w.s.waiting?.on ? ` (${w.s.waiting.on})` : ""}`;
    const detail = (who: string) => `bench_idle: the measurement host has been empty since ${snap.emptySince} (queue read at ${snap.at}${snap.host ? ` on ${snap.host}` : ""}), ${who} — what is missing: ${w.s.waiting?.on || w.s.notes || "the job's submission or its inputs"}`;
    // The lead that waits: named its own step. The lead that submits: named every waiting step of every lead.
    if (w.scope === self) out.push({ kind: "bench_idle", id: w.s.id, thread: undefined, key: `bench_idle:${self}:${w.s.id}:${snap.emptySince}`, detail: detail(`${other}; submit the measurement or say what is missing`) });
    else if (submitter === self) out.push({ kind: "bench_idle", id: w.s.id, thread: undefined, key: `bench_idle:${submitter}:${w.scope}:${w.s.id}:${snap.emptySince}`, detail: detail(`${other}: a step of another lead waits for a measurement; start it, or tell that lead what is missing`) });
  }
  return out;
}

/** What a probe of the measurement host returned: the queue, the cores, or why it could not be read. */
export interface BenchProbe {
  ok: boolean;
  error?: string;
  jobs?: Record<string, BenchJob>;
  cores?: number;
}

/** Fold one probe into the shared snapshot: a failed one keeps the last good reading and marks it unknown. */
export function mergeBenchProbe(prev: BenchSnapshot | undefined, probe: BenchProbe, host: string | undefined, now: Date): BenchSnapshot {
  if (!probe.ok) {
    return {
      at: prev?.at ?? now.toISOString(), ...(host ? { host } : {}), ok: false, ...(probe.error ? { error: probe.error } : {}),
      jobs: prev?.jobs ?? {}, ended: prev?.ended ?? {}, ...(prev?.emptySince ? { emptySince: prev.emptySince } : {}), ...(prev?.cores ? { cores: prev.cores } : {}),
    };
  }
  const jobs = probe.jobs ?? {};
  const ended = { ...(prev?.ended ?? {}) };
  if (prev?.ok) for (const [id, j] of Object.entries(prev.jobs ?? {})) if (!jobs[id]) ended[id] = { lastSeen: j.seenAt, firstMissed: now.toISOString(), ...(j.name ? { name: j.name } : {}) };
  const ids = Object.keys(ended);
  for (const id of ids.slice(0, Math.max(0, ids.length - 200))) delete ended[id];
  const empty = Object.keys(jobs).length === 0;
  const emptySince = empty ? (prev?.ok && prev.emptySince ? prev.emptySince : now.toISOString()) : undefined;
  return {
    at: now.toISOString(), ...(host ? { host } : {}), ok: true, jobs, ended,
    ...(probe.cores ?? prev?.cores ? { cores: probe.cores ?? prev!.cores } : {}),
    ...(emptySince ? { emptySince } : {}),
  };
}
