import { DispatchConfig, type LeadRules } from "./config.js";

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
  /** The repositories cloned for it (`owner/name`), and which of them are upstream, for reading. */
  repos?: string[];
  readOnly?: string[];
  profileId: string;
  slot: string;
  startedAt: string;
  /** How many times the dispatcher has restarted this worker after its session vanished (bounded). */
  respawns?: number;
  /** The job thread in the lead's work room (absent: no runner). A later run can post into it. */
  thread?: string;
  /** The request this worker started for (the lead's worker_request event id), when it came from one. */
  request?: string;
  /** What `agentd prepare` cloned for this job, and where the shared facts were copied (absent: no prepare, or none). */
  clones?: Array<{ repo: string; sha: string }>;
  factsDir?: string | null;
  job?: string;
  /** The lead's step this worker serves: one step has one live worker at a time. */
  step?: string;
  /** The repository the worker was started for (from the request), so a list says what it works on. */
  repo?: string;
  /** Set when `agentd` no longer runs it: it keeps its record (to be read) but not its slot or its place in a limit. */
  endedAt?: string;
}

export const WORKER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export interface SpawnRequest {
  kind: string;
  /** The slot the superagent chose (`<host>-wN`): also the worker's name, its agentd session and its directory. */
  slot: string;
  /** The lead the worker is for: its repositories are that lead's own, and its upstream for reading. */
  lead?: string;
  /** `owner/name` of each repository to clone into the slot. */
  repos: string[];
  /** The owner's approval token was presented and is valid for this kind and slot. */
  approved: boolean;
}

export type SpawnDecision = { ok: true; account: string; needsOwner: boolean; readOnly: string[] } | Refusal;

/** The slot named by a Matrix account (`@mac1-w1:server` is `mac1-w1`). */
export const slotName = (account: string): string => account.slice(1, account.indexOf(":"));

/**
 * Whether `caller` may start this. Pure: it reads the rules and the list of running workers and decides; it never
 * chooses a machine, a slot or a repository, and never falls back to another slot. The order is from cheapest to most
 * specific, so the reason names the first thing that is wrong.
 */
export function checkSpawn(cfg: DispatchConfig, caller: string, req: SpawnRequest, running: WorkerRecord[]): SpawnDecision {
  const rules = cfg.callers[caller];
  if (!rules) return refuse("unknown_caller", `no rules for caller "${caller}"`);
  if (typeof req.kind !== "string" || !cfg.kinds[req.kind]) {
    // The refusal names the kinds that would work, so the next request does not need a lookup (#132: two unknown_kind and four
    // unknown_slot refusals in one day, all fixable by printing the list).
    const allowed = rules.mayStart.length ? rules.mayStart : Object.keys(cfg.kinds);
    return refuse("unknown_kind", `unknown kind ${JSON.stringify(String(req.kind))}; ${caller} may start: ${allowed.join(", ") || "none"}`);
  }
  if (!rules.mayStart.includes(req.kind)) return refuse("kind_not_allowed", `${caller} may not start kind ${req.kind} (allowed: ${rules.mayStart.join(", ") || "none"})`);

  // The slot: it must exist, belong to this kind's machine, and be free. A refusal names which; there is no other slot tried.
  if (typeof req.slot !== "string" || !WORKER_NAME.test(req.slot)) return refuse("unknown_slot", `"${String(req.slot)}" is not a slot name`);
  const kind = cfg.kinds[req.kind];
  const owner = Object.values(cfg.kinds).find((k) => k.slots.some((s) => slotName(s) === req.slot));
  if (!owner) return refuse("unknown_slot", `no slot named ${req.slot} in dispatch.toml; kind ${kind.name} has: ${kind.slots.map(slotName).join(", ")}`);
  if (owner.name !== kind.name) return refuse("slot_kind_mismatch", `slot ${req.slot} belongs to kind ${owner.name} on machine ${owner.machine}, not to kind ${kind.name} on machine ${kind.machine}; kind ${kind.name} has: ${kind.slots.map(slotName).join(", ")}`);
  if (running.some((w) => !w.endedAt && w.name === req.slot)) return refuse("slot_busy", `slot ${req.slot} is running a worker`);

  // Repositories: an allow-list, not a path rule. Only the lead's own, and its upstream for reading.
  if (!Array.isArray(req.repos) || req.repos.some((r) => typeof r !== "string")) return refuse("bad_request", "repos must be a list of owner/name");
  let readOnly: string[] = [];
  if (req.repos.length) {
    const lead = leadOf(cfg, req.lead);
    if (!lead) return refuse("unknown_lead", req.lead === undefined ? "repositories are cloned only for a lead's worker: name the lead" : `no lead named ${JSON.stringify(String(req.lead))}; the leads are: ${Object.keys(cfg.leads).join(", ") || "(none configured)"}`);
    for (const r of req.repos) {
      if (!lead.repos.includes(r) && !lead.upstream.includes(r)) return refuse("repo_not_allowed", `${r} is not one of lead ${lead.name}'s repositories (${[...lead.repos, ...lead.upstream].join(", ")}); upstream may be cloned for reading only`);
    }
    readOnly = req.repos.filter((r) => lead.upstream.includes(r));
  } else if (req.lead !== undefined && !leadOf(cfg, req.lead)) return refuse("unknown_lead", `no lead named ${JSON.stringify(String(req.lead))}: workers are started only for a lead the rules know (${Object.keys(cfg.leads).join(", ") || "none configured"})`);

  const mine = running.filter((w) => !w.endedAt && w.caller === caller && w.kind === req.kind).length;
  const max = rules.maxConcurrent[req.kind];
  if (max !== undefined && mine >= max) return refuse("concurrency_limit", `${caller} already runs ${mine} of kind ${req.kind}; the limit is ${max}`);

  const needsOwner = rules.needsOwner.includes(req.kind);
  if (needsOwner && !req.approved) return refuse("needs_owner", `starting a ${req.kind} needs the owner's approval token (the owner issues one for this kind and slot)`);
  return { ok: true, account: kind.slots.find((s) => slotName(s) === req.slot)!, needsOwner, readOnly };
}

/**
 * The configured lead a name refers to. The same agent is `lead-<name>` everywhere else (its Matrix user, its memory
 * directory, its caller id) and `<name>` in `[lead.<name>]`; accepting both is what stops a correct request from being
 * refused as a repository problem (issue #75: 51 spawns refused as `repo_not_allowed` for a repository the lead had).
 */
export function leadOf(cfg: DispatchConfig, name: string | undefined): LeadRules | undefined {
  if (typeof name !== "string" || !name) return undefined;
  // The exact key first (a configuration may name the table either way), then the other spelling of the same agent.
  const bare = name.startsWith("lead-") ? name.slice(5) : name;
  return cfg.leads[name] ?? cfg.leads[bare] ?? cfg.leads[`lead-${bare}`];
}

/** Whether `caller` may act on a worker it did not start: it may not. */
export function checkOwnership(caller: string, w: WorkerRecord | undefined, name: string): Refusal | undefined {
  if (!w) return refuse("unknown_worker", `no worker named ${String(name)}`);
  // The caller that started it, or the lead it works for: a lead has to be able to look at its own worker and, as the
  // last resort, stop it (it cannot start one, which is the superagent's job).
  const asLead = caller.startsWith("lead-") ? caller.slice(5) : undefined;
  if (w.caller !== caller && !(asLead && w.lead === asLead)) return refuse("not_your_worker", `worker ${name} was started by another caller`);
  return undefined;
}
