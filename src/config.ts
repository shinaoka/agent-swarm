import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";

/** `[models.custom]`: a model pi-ai's registry does not know (or knows differently). */
export interface CustomModel {
  provider: string;
  model: string;
  api: string; // a pi-ai transport, e.g. "openai-completions"
  baseUrl: string;
  apiKeyEnv: string; // name of the environment variable holding the key
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** `[matrix.appservice]`: the project's own homeserver, which pushes events to this program. */
export interface AppserviceConfig {
  /** Base URL of the homeserver as this machine reaches it (`http://127.0.0.1:8008`). */
  homeserverUrl: string;
  /** The agent's own Matrix user id (`@superagent:example.org`); a lead's file may name its own. */
  userId: string;
  /** Where this program listens for the homeserver's pushes. Loopback only unless said otherwise. */
  listen: { host: string; port: number };
  /** Names of environment variables that hold the registration's tokens (never in the configuration). */
  asTokenEnv: string;
  hsTokenEnv: string;
  /** Wake budget per sender (the owner is exempt): at most `max` wakes in any `windowMinutes`. */
  wake: { max: number; windowMinutes: number };
}

export interface ProjectConfig {
  name: string;
  purpose: string;
  /** Repositories the superagent may look at, as `owner/name`. */
  repositories: string[];
  /** `provider/model-id`, as known to pi's model registry. */
  model: string;
  custom?: CustomModel;
  matrix: {
    /** Which implementation of the Matrix port: the Koushi long-poll, or the project's own server as an appservice. */
    backend: "koushi" | "appservice";
    command: string; // the Koushi CLI
    /** The Koushi account; with the appservice, the agent's own Matrix user id. */
    accountId: string;
    appservice?: AppserviceConfig;
    ownerId: string; // the only person who can instruct
    ownerRoom: string;
    workRoom?: string;
  };
  budget: {
    toolCallsPerMessage: number;
    toolSecondsPerMessage: number;
    /** Hard cap on assistant turns in one run. */
    turnsPerRun: number;
    /** Cost ceiling per day over all runs, in the pricing currency of the models (USD). */
    dailyCost: number;
    /** Subagents one thread may start per day. */
    subagentsPerThreadPerDay: number;
  };
  /** Hand over when the context reaches this fraction of the model's window. */
  handoverFraction: number;
  idleMinutes: number;
  stall: { activeSilentHours: number; prReadyHours: number; ciRedHours: number; instructionMinutes: number };
  /** Logins counted as `member` by github-patrol. Empty: the repository owner. */
  github: { members: string[] };
  digestCron: string;
}

export interface ScheduleJob {
  id: string; // file name without extension
  name: string;
  schedule: string;
  gate: string;
  prompt: string;
  report: "on-change" | "always";
}

export interface SubagentRole {
  id: string;
  role: string;
  model: string;
  tools: string[];
  budget: { toolCalls: number };
  result: "review" | "text";
}

/** `leads/<id>.toml`. */
export interface LeadConfig {
  /** File name without extension: what `--lead` names, and what the memory directory is called after. */
  id: string;
  /** The lead's name as Matrix knows it. */
  name: string;
  /** Repositories it is responsible for, as `owner/name`; each must be a repository of the project. It may comment, label and merge here. */
  repos: string[];
  /** Repositories it depends on but must not change (a repository of another lead, or outside the project). Reads only. */
  upstream: string[];
  model: string;
  /**
   * Optional. Matrix ids besides the owner that may wake it: the superagent, other leads and its own workers.
   * This is the soft boundary; Koushi's wake filter is the hard one.
   */
  askers: string[];
  /** Optional. The Matrix account this lead runs as, when it is not the project's `matrix.account_id`. */
  accountId?: string;
  /** Optional, appservice backend: this lead's own Matrix user id (default `@<name>:<the owner's server>`). */
  userId?: string;
  /** Optional, appservice backend: where this lead listens for pushes (`host:port`); each program needs its own port. */
  listen?: string;
}

export interface LoadedConfig {
  dir: string;
  project: ProjectConfig;
  rules: string;
  rulesHash: string;
  schedules: ScheduleJob[];
  subagents: Record<string, SubagentRole>;
  /** Changes whenever anything the program reads from the configuration changes. */
  fingerprint: string;
}

const files = (dir: string, ext: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(ext)).sort() : [];

function req<T>(v: T | undefined, what: string): T {
  if (v === undefined || v === null || v === "") throw new Error(`config: missing ${what}`);
  return v;
}

function parseCustom(c: any): CustomModel {
  const num = (v: unknown, what: string, dflt?: number): number => {
    const x = v ?? dflt;
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new Error(`config: models.custom.${what} must be a non-negative number`);
    return x;
  };
  const cost = c.cost ?? {};
  const input = c.input ?? ["text"];
  if (!Array.isArray(input) || input.some((i) => i !== "text" && i !== "image")) throw new Error(`config: models.custom.input must be a list of "text" / "image"`);
  return {
    provider: req(c.provider, "models.custom.provider"),
    model: req(c.model, "models.custom.model"),
    api: req(c.api, "models.custom.api"),
    baseUrl: req(c.base_url, "models.custom.base_url"),
    apiKeyEnv: req(c.api_key_env, "models.custom.api_key_env"),
    contextWindow: num(c.context_window, "context_window"),
    maxTokens: num(c.max_tokens, "max_tokens"),
    reasoning: c.reasoning ?? false,
    input,
    cost: { input: num(cost.input, "cost.input", 0), output: num(cost.output, "cost.output", 0), cacheRead: num(cost.cache_read, "cost.cache_read", 0), cacheWrite: num(cost.cache_write, "cost.cache_write", 0) },
  };
}

function parseListen(v: unknown, what: string): { host: string; port: number } {
  const m = /^(.+):(\d{1,5})$/.exec(String(v));
  if (!m || Number(m[2]) > 65535) throw new Error(`config: ${what} must be host:port`);
  return { host: m[1], port: Number(m[2]) };
}

function parseAppservice(a: any): AppserviceConfig {
  const pos = (v: unknown, what: string, d: number): number => {
    const x = v ?? d;
    if (typeof x !== "number" || !Number.isInteger(x) || x < 1) throw new Error(`config: matrix.appservice.${what} must be a positive integer`);
    return x;
  };
  return {
    homeserverUrl: String(req(a.homeserver_url, "matrix.appservice.homeserver_url")).replace(/\/+$/, ""),
    userId: req(a.user_id, "matrix.appservice.user_id"),
    listen: parseListen(a.listen ?? "127.0.0.1:9010", "matrix.appservice.listen"),
    asTokenEnv: a.as_token_env ?? "AS_TOKEN",
    hsTokenEnv: a.hs_token_env ?? "HS_TOKEN",
    wake: { max: pos(a.wake_max, "wake_max", 20), windowMinutes: pos(a.wake_window_minutes, "wake_window_minutes", 10) },
  };
}

function parseMembers(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) throw new Error("config: github.members must be a list of logins");
  return v;
}

export function parseProject(text: string): ProjectConfig {
  const t = parse(text) as any;
  const m = req(t.matrix, "[matrix]");
  const backend = m.backend ?? "koushi";
  if (backend !== "koushi" && backend !== "appservice") throw new Error(`config: matrix.backend must be koushi or appservice, not ${backend}`);
  const appservice = backend === "appservice" ? parseAppservice(req(m.appservice, "[matrix.appservice]")) : undefined;
  const custom = t.models?.custom ? parseCustom(t.models.custom) : undefined;
  return {
    name: req(t.name, "name"),
    purpose: t.purpose ?? "",
    repositories: t.repositories ?? [],
    model: req(t.models?.superagent ?? t.model ?? (custom && `${custom.provider}/${custom.model}`), "models.superagent"),
    ...(custom ? { custom } : {}),
    matrix: {
      backend,
      command: m.command ?? "koushi",
      accountId: backend === "appservice" ? (m.account_id ?? appservice!.userId) : req(m.account_id, "matrix.account_id"),
      ...(appservice ? { appservice } : {}),
      ownerId: req(m.owner, "matrix.owner"),
      ownerRoom: req(m.owner_room, "matrix.owner_room"),
      workRoom: m.work_room,
    },
    budget: {
      toolCallsPerMessage: t.budget?.tool_calls_per_message ?? 20,
      toolSecondsPerMessage: t.budget?.tool_seconds_per_message ?? 120,
      turnsPerRun: t.budget?.turns_per_run ?? 40,
      dailyCost: t.budget?.daily_cost ?? 20,
      subagentsPerThreadPerDay: t.budget?.subagents_per_thread_per_day ?? 5,
    },
    handoverFraction: t.handover_fraction ?? 0.5,
    idleMinutes: t.idle_minutes ?? 60,
    stall: {
      activeSilentHours: t.stall?.active_silent_hours ?? 6,
      prReadyHours: t.stall?.pr_ready_hours ?? 6,
      ciRedHours: t.stall?.ci_red_hours ?? 1,
      instructionMinutes: t.stall?.instruction_minutes ?? 10,
    },
    github: { members: parseMembers(t.github?.members) },
    digestCron: t.digest?.schedule ?? "0 8 * * *",
  };
}

export function parseSchedule(id: string, text: string): ScheduleJob {
  const t = parse(text) as any;
  return {
    id,
    name: t.name ?? id,
    schedule: req(t.schedule, `${id}: schedule`),
    gate: req(t.gate, `${id}: gate`),
    prompt: t.prompt ?? "Report what changed.",
    report: t.report === "always" ? "always" : "on-change",
  };
}

export function parseSubagent(id: string, text: string): SubagentRole {
  const t = parse(text) as any;
  return {
    id,
    role: req(t.role, `${id}: role`),
    model: req(t.model, `${id}: model`),
    tools: t.tools ?? [],
    budget: { toolCalls: t.budget?.tool_calls ?? 40 },
    result: t.result === "review" ? "review" : "text",
  };
}

/** The tree hash of `rules/` when the directory is a git repository; else a content hash. */
export function rulesTreeHash(dir: string): string {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "HEAD:rules"], { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    const h = createHash("sha1");
    for (const f of walk(join(dir, "rules"))) h.update(f).update(readFileSync(join(dir, "rules", f)));
    return "content-" + h.digest("hex");
  }
}

function walk(root: string, rel = ""): string[] {
  const here = join(root, rel);
  if (!existsSync(here)) return [];
  return readdirSync(here)
    .sort()
    .flatMap((n) => {
      const r = rel ? `${rel}/${n}` : n;
      return statSync(join(root, r)).isDirectory() ? walk(root, r) : [r];
    });
}

export function loadConfig(dir: string): LoadedConfig {
  const project = parseProject(readFileSync(join(dir, "project.toml"), "utf8"));
  const rulesDir = join(dir, "rules");
  const rules = walk(rulesDir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => `## rules/${f}\n\n${readFileSync(join(rulesDir, f), "utf8").trim()}`)
    .join("\n\n");
  const schedules = files(join(dir, "schedules"), ".toml").map((f) =>
    parseSchedule(f.replace(/\.toml$/, ""), readFileSync(join(dir, "schedules", f), "utf8")),
  );
  const subagents: Record<string, SubagentRole> = {};
  for (const f of files(join(dir, "subagents"), ".toml")) {
    const id = f.replace(/\.toml$/, "");
    subagents[id] = parseSubagent(id, readFileSync(join(dir, "subagents", f), "utf8"));
  }
  const rulesHash = rulesTreeHash(dir);
  const fingerprint = createHash("sha1")
    .update(JSON.stringify({ project, schedules, subagents, rulesHash }))
    .digest("hex");
  return { dir, project, rules, rulesHash, schedules, subagents, fingerprint };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const REPO = /^[\w.-]+\/[\w.-]+$/;

export function parseLead(id: string, text: string, project: ProjectConfig): LeadConfig {
  const t = parse(text) as any;
  const list = (v: unknown, what: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) throw new Error(`config: lead ${id}: ${what} must be a list of strings`);
    return v;
  };
  const repos = list(t.repos, "repos");
  const upstream = list(t.upstream, "upstream");
  for (const r of [...repos, ...upstream]) if (!REPO.test(r)) throw new Error(`config: lead ${id}: not a repository name: ${r}`);
  for (const r of repos) if (!project.repositories.includes(r)) throw new Error(`config: lead ${id}: repository ${r} is not in the project's repositories`);
  for (const r of upstream) if (repos.includes(r)) throw new Error(`config: lead ${id}: ${r} is both its own and upstream`);
  return { id, name: req(t.name, `${id}: name`), repos, upstream, model: req(t.model, `${id}: model`), askers: list(t.askers, "askers"), ...(t.account_id ? { accountId: String(t.account_id) } : {}),
    ...(t.user_id ? { userId: String(t.user_id) } : {}), ...(t.listen ? { listen: String(t.listen) } : {}) };
}

/** Load `leads/<id>.toml` of a configuration directory. */
export function loadLead(dir: string, id: string, project: ProjectConfig): LeadConfig {
  if (!ID.test(id)) throw new Error(`config: not a lead name: ${id}`);
  const file = join(dir, "leads", `${id}.toml`);
  if (!existsSync(file)) throw new Error(`config: no lead ${id} (expected ${file})`);
  return parseLead(id, readFileSync(file, "utf8"), project);
}

/** A lead's Matrix user id with the appservice backend: its own `user_id`, else `@<name>:<the server of matrix.appservice.user_id>`. */
export function leadUserId(project: ProjectConfig, lead: LeadConfig): string | undefined {
  const a = project.matrix.appservice;
  if (!a) return undefined;
  return lead.userId ?? `@${lead.name}:${a.userId.slice(a.userId.indexOf(":") + 1)}`;
}
