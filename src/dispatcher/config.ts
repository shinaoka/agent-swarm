import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";

/** A machine `agentd` runs on: this one, or one reached over SSH with a key only the dispatcher holds. */
export interface MachineConfig {
  name: string;
  local: boolean;
  ssh?: string;
  /** Absolute path of the private key. Only the dispatcher process reads it. */
  key?: string;
  /**
   * #263: this machine's facts directory, overriding `[facts] dir` — the Mac's home is `/Users`, the Linux hosts' `/home`, so
   * one absolute path cannot serve both. A leading `~` is expanded **on the target** by `agentd prepare`, never here.
   */
  factsDir?: string;
}

/** A kind of agent: where it runs and what Koushi sets up for it. Its name is also the `agentd` kind. */
export interface KindConfig {
  name: string;
  machine: string;
  /** The Koushi grant template (owner-authored): "worker" or "advisor". */
  template: "worker" | "advisor";
  /** Koushi slot accounts of the pool this kind draws from. */
  slots: string[];
  /** Who may wake it (Koushi checks them against the template's ceiling). */
  senders: string[];
  rooms: string[];
  spaces: string[];
}

export interface CallerRules {
  name: string;
  mayStart: string[];
  /** A kind with no entry is limited only by its slots. */
  maxConcurrent: Record<string, number>;
  needsOwner: string[];
}

/**
 * `[lead.<name>]`: which repositories may be cloned for one lead's workers, and the room and account that let the lead
 * and its workers reach each other. There is deliberately no quota here: capacity belongs to kinds and machines.
 */
export interface LeadRules {
  name: string;
  /** The lead's own repositories (`owner/name`): the only ones cloned for its workers to change. */
  repos: string[];
  /** The lead's upstream repositories: cloned for reading only. */
  upstream: string[];
  /** The lead's work room (`#sir-<lead>`): its workers are invited to it. */
  room?: string;
  /** The lead's Matrix account: it may wake its workers, besides the kind's senders (the superagent). */
  user?: string;
  /**
   * The lead's memory directory. With it the dispatcher can hand a worker the lead's full instructions even when the
   * superagent passed only the one-line brief: it reads `reports/<step>-*.md` itself (2026-12-07, two workers burned turns
   * on a brief that pointed at a file nobody had copied into the slot).
   */
  memory?: string;
}

/** `[matrix]`: slot accounts through the superagent's appservice registration, instead of Koushi's owner surface. */
export interface MatrixConfig {
  /** The homeserver as the dispatcher's machine reaches it. */
  homeserverUrl: string;
  /** The superagent's registration: its own id (it opens each job thread and invites the slots) and the environment variable holding its as_token. */
  userId: string;
  asTokenEnv: string;
  /** What every runner is told: at most `max` wakes per sender within `windowSeconds`. */
  wake: { max: number; windowSeconds: number };
}

export interface DispatchConfig {
  /** Koushi's `owner_dir`: `owner.sock`, `delegate.json`, `delegate.secret`. Absent when `[matrix]` is used. */
  koushiOwnerDir?: string;
  matrix?: MatrixConfig;
  /** The configuration's `rules/facts/shared/`, as the worker machines see it; copied into each prepared slot. */
  factsDir?: string;
  machines: Record<string, MachineConfig>;
  kinds: Record<string, KindConfig>;
  callers: Record<string, CallerRules>;
  leads: Record<string, LeadRules>;
}

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MATRIX_USER = /^@[^\s:]+:[^\s]+$/;
/** A room id (`!opaque`; since room version 12 it has no `:server` part, and Tuwunel 2.x makes those) or an alias (`#name:server`). */
const MATRIX_ROOM = /^(?:![^\s:]+(?::\S+)?|#[^\s:]+:\S+)$/;
const SSH_HOST = /^[A-Za-z0-9_][A-Za-z0-9_.@:-]*$/;
export const MAX_CONCURRENT = 64;

const fail = (msg: string): never => {
  throw new Error(`dispatch.toml: ${msg}`);
};

/** `~` and `~/x` to the home directory. */
export function expandHome(p: string, home: string): string {
  return p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
}

function noExtra(where: string, t: Record<string, unknown>, allowed: string[]): void {
  for (const k of Object.keys(t)) if (!allowed.includes(k)) fail(`${where}: unknown key "${k}" (allowed: ${allowed.join(", ")})`);
}

function table(v: unknown, where: string): Record<string, any> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail(`${where} must be a table`);
  return v as Record<string, any>;
}

function strings(v: unknown, where: string, opts: { min?: number; pattern?: RegExp; patternName?: string } = {}): string[] {
  if (v === undefined) v = [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) return fail(`${where} must be a list of strings`);
  const list = v as string[];
  if (opts.pattern) for (const x of list) if (!opts.pattern.test(x)) fail(`${where}: "${x}" is not ${opts.patternName}`);
  if (new Set(list).size !== list.length) fail(`${where} has a duplicate`);
  if (list.length < (opts.min ?? 0)) fail(`${where} must not be empty`);
  return list;
}

const absolutePath = (v: unknown, where: string, home: string): string => {
  if (typeof v !== "string" || !v) return fail(`${where} is required`);
  const p = expandHome(v as string, home);
  if (!isAbsolute(p)) return fail(`${where} must be an absolute path (or start with ~/), not "${v}"`);
  return resolve(p);
};

/**
 * Parse and validate `dispatch.toml`. Every mistake throws: the dispatcher refuses to start on a broken file,
 * since a rule that silently did not apply would be a rule that was not enforced.
 */
export function parseDispatch(text: string, opts: { home?: string } = {}): DispatchConfig {
  const home = opts.home ?? homedir();
  let t: Record<string, any>;
  try {
    t = parse(text) as Record<string, any>;
  } catch (e) {
    return fail(`not valid TOML: ${(e as Error).message}`);
  }
  noExtra("top level", t, ["koushi", "matrix", "facts_dir", "machine", "kind", "caller", "lead"]);

  if (t.koushi !== undefined && t.matrix !== undefined) fail("[koushi] and [matrix] are alternatives: slot accounts come from one of them");
  let koushiOwnerDir: string | undefined;
  let matrix: MatrixConfig | undefined;
  if (t.matrix !== undefined) {
    const m = table(t.matrix, "[matrix]");
    noExtra("[matrix]", m, ["homeserver_url", "user_id", "as_token_env", "wake_max", "wake_window_seconds"]);
    if (typeof m.homeserver_url !== "string" || !/^https?:\/\/[^\s]+$/.test(m.homeserver_url)) fail("matrix.homeserver_url must be an http(s) URL");
    if (typeof m.user_id !== "string" || !MATRIX_USER.test(m.user_id)) fail("matrix.user_id must be the superagent's Matrix user id");
    if (typeof m.as_token_env !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(m.as_token_env)) fail("matrix.as_token_env must name an environment variable");
    const num = (v: unknown, d: number, what: string) => { if (v === undefined) return d; if (typeof v !== "number" || !Number.isInteger(v) || v < 1) fail(`matrix.${what} must be a whole number of at least 1`); return v as number; };
    matrix = { homeserverUrl: m.homeserver_url.replace(/\/+$/, ""), userId: m.user_id, asTokenEnv: m.as_token_env, wake: { max: num(m.wake_max, 5, "wake_max"), windowSeconds: num(m.wake_window_seconds, 600, "wake_window_seconds") } };
  } else {
    koushiOwnerDir = absolutePath(table(t.koushi ?? fail("[koushi] or [matrix] is required"), "[koushi]").owner_dir, "koushi.owner_dir", home);
    noExtra("[koushi]", t.koushi, ["owner_dir"]);
  }

  const factsDir = t.facts_dir === undefined ? undefined : absolutePath(t.facts_dir, "facts_dir", home);

  const machines: Record<string, MachineConfig> = {};
  for (const [name, raw] of Object.entries(table(t.machine ?? {}, "[machine]"))) {
    if (!NAME.test(name)) fail(`machine name "${name}" is not a lower-case name`);
    const m = table(raw, `[machine.${name}]`);
    // #263: this machine's facts directory (the Mac's home differs from the Linux hosts').
    noExtra(`[machine.${name}]`, m, ["local", "ssh", "key", "facts_dir"]);
    const mf = typeof m.facts_dir === "string" && m.facts_dir.trim() ? m.facts_dir.trim() : undefined;
    if (mf !== undefined && !mf.startsWith("/") && !mf.startsWith("~")) fail(`machine.${name}.facts_dir must be an absolute path or start with ~, not ${JSON.stringify(mf)}`);
    if (m.local === true) {
      if (m.ssh !== undefined || m.key !== undefined) fail(`machine.${name}: a local machine has no ssh or key`);
      machines[name] = { ...(mf ? { factsDir: mf } : {}), name, local: true };
      continue;
    }
    if (typeof m.ssh !== "string" || !SSH_HOST.test(m.ssh)) fail(`machine.${name}.ssh must be user@host (no leading "-"), or set local = true`);
    machines[name] = { ...(mf ? { factsDir: mf } : {}), name, local: false, ssh: m.ssh, key: absolutePath(m.key, `machine.${name}.key`, home) };
  }

  const kinds: Record<string, KindConfig> = {};
  const slotOwner = new Map<string, string>();
  const slotNames = new Set<string>();
  for (const [name, raw] of Object.entries(table(t.kind ?? {}, "[kind]"))) {
    if (!NAME.test(name)) fail(`kind name "${name}" is not a lower-case name`);
    const k = table(raw, `[kind.${name}]`);
    noExtra(`[kind.${name}]`, k, ["machine", "template", "slots", "senders", "rooms", "spaces", "family_use"]);
    // Read by the superagent's plain grant (#269), checked here so that a typing error stops the program instead of being ignored.
    if (k.family_use !== undefined && k.family_use !== "reviews" && k.family_use !== "none") fail(`kind.${name}.family_use must be "reviews" or "none"`);
    if (typeof k.machine !== "string" || !machines[k.machine]) fail(`kind.${name}.machine "${k.machine}" is not a [machine.*]`);
    if (k.template !== "worker" && k.template !== "advisor") fail(`kind.${name}.template must be "worker" or "advisor"`);
    const slots = strings(k.slots, `kind.${name}.slots`, { min: 1, pattern: MATRIX_USER, patternName: "a Matrix user id" });
    for (const s of slots) {
      const other = slotOwner.get(s);
      if (other) fail(`slot ${s} belongs to kind ${other} and kind ${name}: a slot serves one kind`);
      slotOwner.set(s, name);
      // The slot's name (the account's local part) is also its agentd session and its directory.
      const slotName = s.slice(1, s.indexOf(":"));
      if (!NAME.test(slotName)) fail(`kind.${name}.slots: "${s}": the slot name "${slotName}" is not a lower-case name (it is also the agentd session and the directory)`);
      if (slotNames.has(slotName)) fail(`slot name ${slotName} is used twice`);
      slotNames.add(slotName);
    }
    const rooms = strings(k.rooms, `kind.${name}.rooms`, { pattern: MATRIX_ROOM, patternName: "a Matrix room id" });
    const spaces = strings(k.spaces, `kind.${name}.spaces`, { pattern: MATRIX_ROOM, patternName: "a Matrix space id" });
    if (!rooms.length && !spaces.length && !matrix) fail(`kind.${name} needs rooms or spaces: a profile with none would be unrestricted`);
    kinds[name] = {
      name, machine: k.machine, template: k.template, slots, rooms, spaces,
      senders: strings(k.senders, `kind.${name}.senders`, { min: 1, pattern: MATRIX_USER, patternName: "a Matrix user id" }),
    };
  }

  const callers: Record<string, CallerRules> = {};
  for (const [name, raw] of Object.entries(table(t.caller ?? {}, "[caller]"))) {
    if (!NAME.test(name)) fail(`caller name "${name}" is not a lower-case name`);
    const c = table(raw, `[caller.${name}]`);
    const where = `caller.${name}`;
    noExtra(`[${where}]`, c, ["may_start", "max_concurrent", "needs_owner"]);
    const known = (list: string[], what: string) => { for (const k of list) if (!kinds[k]) fail(`${where}.${what}: unknown kind "${k}" (defined: ${Object.keys(kinds).join(", ") || "none"})`); };
    const mayStart = strings(c.may_start, `${where}.may_start`);
    known(mayStart, "may_start");
    const needsOwner = strings(c.needs_owner, `${where}.needs_owner`);
    known(needsOwner, "needs_owner");
    for (const k of needsOwner) if (!mayStart.includes(k)) fail(`${where}.needs_owner names "${k}", which is not in may_start`);
    const maxConcurrent: Record<string, number> = {};
    for (const [k, n] of Object.entries(table(c.max_concurrent ?? {}, `${where}.max_concurrent`))) {
      known([k], "max_concurrent");
      if (!mayStart.includes(k)) fail(`${where}.max_concurrent names "${k}", which is not in may_start`);
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_CONCURRENT) fail(`${where}.max_concurrent.${k} must be a whole number from 1 to ${MAX_CONCURRENT}, not ${JSON.stringify(n)}`);
      if (n > kinds[k].slots.length) fail(`${where}.max_concurrent.${k} = ${n} can never be reached: kind ${k} has ${kinds[k].slots.length} slot(s)`);
      maxConcurrent[k] = n;
    }
    callers[name] = { name, mayStart, maxConcurrent, needsOwner };
  }
  if (!Object.keys(callers).length) fail("no [caller.*]: nobody could start anything");

  const leads: Record<string, LeadRules> = {};
  for (const [name, raw] of Object.entries(table(t.lead ?? {}, "[lead]"))) {
    if (!NAME.test(name)) fail(`lead name "${name}" is not a lower-case name`);
    const l = table(raw, `[lead.${name}]`);
    const where = `lead.${name}`;
    // No max_concurrent here: with several machines only the superagent sees where capacity is, and a per-lead quota would strand it.
    noExtra(`[${where}]`, l, ["repos", "upstream", "room", "user", "memory"]);
    const repos = strings(l.repos, `${where}.repos`, { min: 1, pattern: REPO, patternName: "a repository (owner/name)" });
    const upstream = strings(l.upstream, `${where}.upstream`, { pattern: REPO, patternName: "a repository (owner/name)" });
    for (const r of upstream) if (repos.includes(r)) fail(`${where}: ${r} is both its own and upstream`);
    if (l.room !== undefined && (typeof l.room !== "string" || !MATRIX_ROOM.test(l.room))) fail(`${where}.room must be a Matrix room id`);
    if (l.user !== undefined && (typeof l.user !== "string" || !MATRIX_USER.test(l.user))) fail(`${where}.user must be a Matrix user id`);
    if (l.memory !== undefined && (typeof l.memory !== "string" || !l.memory.trim())) fail(`${where}.memory must be a directory`);
    leads[name] = { name, repos, upstream, ...(l.room ? { room: l.room } : {}), ...(l.user ? { user: l.user } : {}), ...(l.memory ? { memory: String(l.memory) } : {}) };
  }
  return { ...(koushiOwnerDir ? { koushiOwnerDir } : {}), ...(matrix ? { matrix } : {}), ...(factsDir ? { factsDir } : {}), machines, kinds, callers, leads };
}

export function loadDispatch(file: string, opts: { home?: string } = {}): DispatchConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new Error(`dispatch.toml: cannot read ${file}: ${(e as Error).message}`);
  }
  return parseDispatch(text, opts);
}
