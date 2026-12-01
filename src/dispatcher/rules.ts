import { isAbsolute, resolve } from "node:path";
import { DispatchConfig, expandHome, isUnder } from "./config.js";

/** A refusal: a stable token for programs and a sentence for the superagent. Never carries a secret. */
export interface Refusal {
  ok: false;
  reason: string;
  message: string;
}

export const refuse = (reason: string, message: string): Refusal => ({ ok: false, reason, message });

/** A worker the dispatcher started and still counts. */
export interface WorkerRecord {
  name: string;
  kind: string;
  caller: string;
  /** The lead it works for, when it was started for one. */
  lead?: string;
  machine: string;
  cwd?: string;
  profileId: string;
  slot: string;
  startedAt: string;
  /** Set when `agentd` no longer runs it: it keeps its record (to be read) but not its slot or its place in a limit. */
  endedAt?: string;
}

export const WORKER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export interface SpawnRequest {
  kind: string;
  name: string;
  cwd?: string;
  /** The lead the worker is for: its workers work only under that lead's `cwd_under` (and still under the caller's). */
  lead?: string;
  /** The owner's approval token was presented and is valid for this kind and name. */
  approved: boolean;
}

export type SpawnDecision = { ok: true; cwd: string; needsOwner: boolean } | Refusal;

/**
 * Whether `caller` may start this. Pure: it reads the rules and the list of running workers and decides.
 * The order is from cheapest to most specific, so the reason names the first thing that is wrong.
 */
export function checkSpawn(cfg: DispatchConfig, caller: string, req: SpawnRequest, running: WorkerRecord[], home?: string): SpawnDecision {
  const rules = cfg.callers[caller];
  if (!rules) return refuse("unknown_caller", `no rules for caller "${caller}"`);
  if (typeof req.kind !== "string" || !cfg.kinds[req.kind]) return refuse("unknown_kind", `unknown kind "${String(req.kind)}"`);
  if (!rules.mayStart.includes(req.kind)) return refuse("kind_not_allowed", `${caller} may not start kind ${req.kind} (allowed: ${rules.mayStart.join(", ") || "none"})`);
  if (typeof req.name !== "string" || !WORKER_NAME.test(req.name)) return refuse("bad_name", `a worker name is lower-case letters, digits, "-" and "_", starting with a letter, at most 32 characters`);
  if (running.some((w) => w.name === req.name)) return refuse("name_in_use", `a worker named ${req.name} already exists`);

  let root = rules.cwdUnder;
  let cwd = root;
  if (req.lead !== undefined) {
    const lead = typeof req.lead === "string" ? cfg.leads[req.lead] : undefined;
    if (!lead) return refuse("unknown_lead", `no [lead.${String(req.lead)}] in dispatch.toml: workers are started only for a lead the rules know`);
    // The lead's directory must lie inside the caller's, or no worker for it could start: say so rather than start one outside.
    if (!isUnder(rules.cwdUnder, lead.cwdUnder)) return refuse("lead_outside_caller", `lead ${lead.name}'s directory ${lead.cwdUnder} is outside ${caller}'s ${rules.cwdUnder}`);
    root = lead.cwdUnder;
    cwd = root;
  }
  if (req.cwd !== undefined) {
    if (typeof req.cwd !== "string" || !req.cwd) return refuse("cwd_not_absolute", "cwd must be a path");
    const p = expandHome(req.cwd, home ?? process.env.HOME ?? "/");
    if (!isAbsolute(p)) return refuse("cwd_not_absolute", `cwd must be an absolute path, not "${req.cwd}"`);
    cwd = resolve(p);
    if (!isUnder(root, cwd)) return refuse("cwd_outside", `cwd ${cwd} is outside ${root}${req.lead ? ` (lead ${req.lead}'s directory)` : ""}`);
  }

  const mine = running.filter((w) => !w.endedAt && w.caller === caller && w.kind === req.kind).length;
  const max = rules.maxConcurrent[req.kind];
  if (max !== undefined && mine >= max) return refuse("concurrency_limit", `${caller} already runs ${mine} of kind ${req.kind}; the limit is ${max}`);

  const needsOwner = rules.needsOwner.includes(req.kind);
  if (needsOwner && !req.approved) return refuse("needs_owner", `starting a ${req.kind} needs the owner's approval token (the owner issues one for this kind and name)`);
  return { ok: true, cwd, needsOwner };
}

/** Whether `caller` may act on a worker it did not start: it may not. */
export function checkOwnership(caller: string, w: WorkerRecord | undefined, name: string): Refusal | undefined {
  if (!w) return refuse("unknown_worker", `no worker named ${String(name)}`);
  if (w.caller !== caller) return refuse("not_your_worker", `worker ${name} was started by another caller`);
  return undefined;
}
