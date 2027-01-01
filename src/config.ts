import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import { parseGateRef } from "./gates/ref.js";
import { compactionLimits, MIN_COMPACT_AT_TOKENS, type CompactionLimits, type SessionCompaction } from "./session-limits.js";

/** `[models.custom]`: a model pi-ai's registry does not know (or knows differently). */
/** A time band (UTC, `HH:MM`; `to` may wrap past midnight) with its own rates, e.g. a peak-price band. */
export interface CostWindow { from: number; to: number; input: number; output: number; cacheRead: number; cacheWrite: number; /** UTC weekdays (0 = Sunday); absent: every day. */ days?: number[] }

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
  /** Time bands (UTC) with their own rates, e.g. an off-peak discount; outside them `cost` applies. */
  costWindows?: CostWindow[];
  /**
   * UTC weekday hours when this provider is at peak, as `[from, to)` pairs (`[[12,18]]`): the agent prefers a provider
   * that is off-peak now, and both agents and workers switch between them by the clock (2026-12-07).
   */
  peakUtc?: Array<[number, number]>;
  /** Extra request headers the endpoint requires (a gateway's routing header, say). */
  headers?: Record<string, string>;
  /**
   * A header the endpoint wants a **conversation id** in (`CommandCode-Session-Id`, from 2026-12-23: a request without one
   * fails with 400 `session_id_required`). The run sets it per conversation — the thread's id — so a retry or a follow-up
   * in the same conversation reuses it and the provider can serve it from cache.
   */
  sessionHeader?: string;
  /**
   * #300: the provider routes prompt-cache hits by a session key (`x-session-affinity`): without one, the same prompt can
   * miss between replicas and costs 50 times the cached price. Sets pi-ai's `compat.sendSessionAffinityHeaders`. Off by
   * default; Ollama Cloud needs none.
   */
  sessionAffinity?: boolean;
  /**
   * How the endpoint switches thinking off: pi-ai's `thinkingFormat` for the wire format ("deepseek" sends
   * `thinking: {type: "disabled"}`). With it set and no reasoning effort, a model that reasons by default stops doing so —
   * measured 2026-12-05, reasoning was 4 of every 5 output tokens the agents paid for.
   */
  thinkingFormat?: string;
  /** How hard the model may think when it does: "low", "high" or "max" (the endpoint's own scale). */
  reasoningEffort?: string;
  /**
   * #260: the value this endpoint wants for "thinking off" (`reasoning_effort: none` on Ollama Cloud). Without it pi-ai
   * sends nothing for the off level on the openai thinking format, and the endpoint then reasons by default.
   */
  thinkingOffValue?: string;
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

/** The budget fields a lead may override; the others (turns per run) are the project's. */
export interface LeadBudget {
  /** The lead's own daily budget in dollars (#126). The day's spend narrows what may wake it; it never silences the owner. */
  dailyCost?: number;
  /** The least time between two of this lead's runs, in seconds (#126). Falls back to the project's `budget.min_interval_seconds`. */
  intervalSeconds?: number;
  subagentsPerThreadPerDay?: number;
  toolCallsPerMessage?: number;
  toolSecondsPerMessage?: number;
}

/** #260: the levels a per-wake setting may name (`off` means "do not think"). */
export type ReasoningLevel = "off" | "low" | "high" | "max";
export const REASONING_LEVELS: ReasoningLevel[] = ["off", "low", "high", "max"];
/** Every wake kind a run can be started for; a per-wake entry must name one of these. */
export const WAKE_KINDS = ["owner", "other", "gate", "subagent_result", "step_ready", "stall", "digest", "system", "ask", "debrief", "patrol_diff", "worker_event", "upstream_request", "dispatch"] as const;

export interface ProjectConfig {
  name: string;
  /** IANA zone for every time the program writes; the agents write their times in it too. */
  timezone: string;
  purpose: string;
  /** Repositories the superagent may look at, as `owner/name`. */
  repositories: string[];
  /** Repositories outside the project's where an agent may open/read issues only (the framework's own repository, say). */
  issueRepos?: string[];
  /**
   * Worker kinds an implementation step may go to, most preferred first (owner, 2026-12-22: implementation goes to sonnet
   * and agy). Absent: no preference is enforced and any kind may carry an implementation.
   */
  implementationKinds?: string[];
  /**
   * Worker kinds that must not carry an implementation (the DeepSeek kinds while the owner's 2026-12-22 instruction
   * stands): a request for one on a step that is not a review is refused, naming `implementationKinds`. Reviews and bulk
   * reading are not implementation and are not refused.
   */
  notForImplementation?: string[];
  /** `provider/model-id`, as known to pi's model registry. */
  model: string;
  custom?: CustomModel;
  /** More providers serving the same model: each carries `peak_utc`, and the run takes the one that is off-peak now. */
  alternates?: CustomModel[];
  /**
   * #260 (owner, 2026-12-24): the reasoning level per wake kind — `dispatch = "off"`, `stall = "off"`, everything else
   * `low`. A kind that is not listed uses `reasoningEffort`; a run that holds several kinds takes the highest level.
   */
  reasoningByWake?: Record<string, ReasoningLevel>;
  /** #319: repositories (and paths) whose PRs need the owner's approval message before `pr_merge` (see `owner-merge.ts`). */
  ownerMerge?: import("./owner-merge.js").OwnerMergeRule[];
  /** #323: the cheap first read of every new PR/head (see `first-read.ts`); absent: no first reads. */
  firstRead?: import("./first-read.js").FirstReadConfig;
  /** #279: the measurement host whose job queue the program reads, and the lead that submits measurements (see `ledger/waits.ts`). */
  bench?: { host?: string; lead?: string };
  /**
   * #309: the agents that keep one continuing session across their runs (`"superagent"`, `"lead:<id>"`), from
   * `[session] enabled = [...]` of the project. Absent: every run starts from a freshly built context, as before. A switch
   * per agent (one lead first).
   */
  sessionEnabled?: string[];
  /**
   * #308: the agents whose session key is sent as `prompt_cache_key` in the request body too, next to the affinity headers,
   * from `[session] body_cache_key = [...]`. A trial per agent: the provider names both ways as equal.
   */
  sessionBodyCacheKey?: string[];
  /**
   * #330: when a continuing session is compacted, in the provider's tokens, and how much stays word for word:
   * `[session] compact_at_tokens`, `keep_tokens`, and the same two per agent in `[session.agents."lead:<id>"]`.
   */
  sessionCompaction?: SessionCompaction;
  /** #252: the project's rule about which provider may give the final review (see `review-rule.ts`). */
  mergeReview?: import("./review-rule.js").ReviewRule;
  /**
   * Providers that must not be used now, by provider id (`unavailable = ["opencode-go"]`): one whose quota is gone
   * answers 429 whatever the clock says. The owner flips it; a quota error is reported, not silently overridden (2026-12-10).
   */
  unavailable?: string[];
  /**
   * #304 (owner, 2026-12-28): providers the owner has **moved away from**. They are never chosen and never probed, even when
   * a stored probe says they answer — `unavailable` keeps its meaning (quota gone; the six-hourly probe brings it back).
   */
  retired?: string[];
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
    /** Ceiling over the sum of every agent's cost per day. Absent: no project ceiling (not zero). */
    projectDailyCost?: number;
    /** `[budget.lead.<id>]`: what a lead sets differently from the values above. Absent fields fall back to them. */
    lead: Record<string, LeadBudget>;
  /** The least time between two runs of one agent, in seconds (#126). Owner messages bypass it. */
  minIntervalSeconds: number;
  /** At the last budget stage, one program wake an hour still goes through, so a spent day does not freeze the swarm (#126). */
  trickleSeconds?: number;
  };
  /** Hand over when the context reaches this fraction of the model's window. */
  handoverFraction: number;
  idleMinutes: number;
  stall: { activeSilentHours: number; prReadyHours: number; ciRedHours: number; instructionMinutes: number; parkMaxDays?: number; instructionStaleHours?: number; /** #231: how long a `needs_owner` question may wait before the patrol reports it. */ questionHours: number };
  /** Logins counted as `member` by github-patrol. Empty: the repository owner. */
  /** The bot is the deployment's own GitHub App login (the App slug, without `[bot]`): its PRs are the swarm's own. */
  github: { members: string[]; /** The owner's GitHub login: a PR by anyone else is the owner's to merge. */ owner?: string; bot?: string; /** Logins whose verdict comments count (#189): default the App (bot/slug[bot]); an empty list means the App alone. */ verdictAuthors?: string[] };
  digestCron: string;
  /** Nudge a run to write its handoff when it moved something and left the handoff older (default off). */
  handoffNudge: boolean;
  /** `[schedules]`: limits on what agents make and run themselves. */
  schedules: { maxPerAgent: number; scriptTimeoutSeconds: number; scriptOutputBytes: number };
}

export interface ScheduleJob {
  id: string; // file name without extension
  name: string;
  /** Who runs it and hears the result: `superagent` (default) or `lead:<id>`. */
  owner: string;
  schedule: string;
  gate: string;
  /** A script that receives the gate's output on stdin; its stdout is what the subagent or the owner gets. */
  prepare?: string;
  /** A subagent role (`subagents/<role>.toml`, result `text`): the changed output goes to it, not to the owner. */
  subagent?: string;
  prompt: string;
  report: "on-change" | "always";
}

export const OWNER_RE = /^(superagent|lead:[A-Za-z0-9][A-Za-z0-9_-]*)$/;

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
  /**
   * Optional, default 4. How many `todo` steps this lead keeps as a standing queue of dispatch-ready work (#119): at every
   * wake below this number, the program lists the open `ai-ready` issues of its repositories that no step names.
   */
  queue?: number;
  /**
   * Optional. How many workers this lead should keep busy (#132). Below it, with a free slot, the lead is woken to fill; the
   * number lives here because the daemon that acts on it is the one that reads this file.
   */
  targetWorkers?: number;
  /** Optional, appservice backend: this lead's own Matrix user id (default `@<name>:<the owner's server>`). */
  userId?: string;
  /** Optional. The lead's work room (`#sir-<lead>`), where its workers talk to it; default: the project's `matrix.work_room`. */
  workRoom?: string;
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
  /** `leads/<id>.toml`, by id: the superagent knows which leads exist and which Matrix account each runs as. */
  leads: Record<string, LeadConfig>;
  /** `machines.toml` as written (no secrets: the dispatcher alone holds keys): what the dispatch lane reads to choose a machine. Empty when absent. */
  machines: string;
  /**
   * `[kind.*]` of `dispatch.toml` — the one slot/kind inventory (#177): the dispatcher starts only these slots and the
   * superagent's plain grant must pick from the same list, or it asks for a slot no kind owns (`[unknown_slot]`). The
   * slot names are the local parts of the kind's Matrix accounts (`@evo-w2:domain` → `evo-w2`). Empty when absent.
   */
  dispatchKinds: Record<string, DispatchKindEntry>;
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
  if (c.session_affinity !== undefined && typeof c.session_affinity !== "boolean") throw new Error("config: models.custom.session_affinity must be true or false");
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
    ...(cost.windows !== undefined ? { costWindows: parseCostWindows(cost.windows) } : {}),
    ...(c.headers !== undefined ? { headers: parseHeaders(c.headers) } : {}),
    ...(typeof c.session_header === "string" && c.session_header ? { sessionHeader: c.session_header } : {}),
    ...(c.session_affinity === true ? { sessionAffinity: true } : {}),
    ...(typeof c.thinking_format === "string" && c.thinking_format ? { thinkingFormat: c.thinking_format } : {}),
    ...(typeof c.thinking_off_value === "string" && c.thinking_off_value ? { thinkingOffValue: c.thinking_off_value } : {}),
    ...(typeof c.reasoning_effort === "string" && c.reasoning_effort ? { reasoningEffort: c.reasoning_effort } : {}),
    ...(c.peak_utc !== undefined ? { peakUtc: parsePeak(c.peak_utc) } : {}),
  };
}

/** `peak_utc = [[12, 18], [1, 4]]`: UTC weekday hours, `[from, to)`; `to` may not wrap (split it instead). */
function parsePeak(v: unknown): Array<[number, number]> {
  if (!Array.isArray(v) || !v.length) throw new Error("config: peak_utc must be a list of [from, to] hour pairs");
  return v.map((pair: unknown) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error("config: peak_utc entries must be [from, to]");
    const [a, b] = pair as number[];
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || a > 23 || b < 0 || b > 24 || a >= b) throw new Error(`config: peak_utc ${JSON.stringify(pair)} is not [from, to) in 0..24`);
    return [a, b] as [number, number];
  });
}

/** `[models.custom.headers]`: literal request headers (string keys and values). */
function parseHeaders(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("config: models.custom.headers must be a table of strings");
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val !== "string") throw new Error(`config: models.custom.headers.${k} must be a string`);
    out[k] = val;
  }
  return out;
}

/** `[[models.custom.cost.windows]]`: `from`/`to` are UTC times ("HH:MM"); a window with `to` <= `from` wraps midnight. */
function parseCostWindows(v: unknown): CostWindow[] {
  if (!Array.isArray(v)) throw new Error("config: models.custom.cost.windows must be a list of tables");
  const at = (x: unknown, what: string): number => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(x));
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`config: models.custom.cost.windows.${what} must be HH:MM (UTC), not ${String(x)}`);
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const num = (x: unknown, what: string): number => {
    if (typeof x !== "number" || !Number.isFinite(x) || x < 0) throw new Error(`config: models.custom.cost.windows.${what} must be a non-negative number`);
    return x;
  };
  const DAYS: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  const days = (x: unknown, what: string): number[] | undefined => {
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || !x.length) throw new Error(`config: models.custom.cost.windows.${what} must be a non-empty list of weekdays (sun..sat)`);
    return x.map((d) => {
      const n = DAYS[String(d).toLowerCase()];
      if (n === undefined) throw new Error(`config: models.custom.cost.windows.${what} names ${JSON.stringify(d)}; use sun..sat`);
      return n;
    });
  };
  return v.map((w: any, i: number) => ({
    from: at(w.from, `[${i}].from`), to: at(w.to, `[${i}].to`),
    input: num(w.input, `[${i}].input`), output: num(w.output, `[${i}].output`),
    cacheRead: num(w.cache_read, `[${i}].cache_read`), cacheWrite: num(w.cache_write, `[${i}].cache_write`),
    ...(w.days !== undefined ? { days: days(w.days, `[${i}].days`) } : {}),
  }));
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

function budgetNumber(v: unknown, what: string): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`config: ${what} must be a non-negative number`);
  return v;
}

function parseLeadBudgets(v: unknown): Record<string, LeadBudget> {
  if (v === undefined) return {};
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("config: budget.lead must be a table of [budget.lead.<name>]");
  const out: Record<string, LeadBudget> = {};
  for (const [id, b] of Object.entries(v as Record<string, any>)) {
    const w = `budget.lead.${id}`;
    const known = ["daily_cost", "subagents_per_thread_per_day", "tool_calls_per_message", "tool_seconds_per_message"];
    for (const k of Object.keys(b ?? {})) if (!known.includes(k)) throw new Error(`config: ${w}.${k} is not a per-lead budget (allowed: ${known.join(", ")})`);
    const o: LeadBudget = {};
    const set = <K extends keyof LeadBudget>(k: K, x: number | undefined) => { if (x !== undefined) o[k] = x; };
    set("dailyCost", budgetNumber(b.daily_cost, `${w}.daily_cost`));
    set("subagentsPerThreadPerDay", budgetNumber(b.subagents_per_thread_per_day, `${w}.subagents_per_thread_per_day`));
    set("toolCallsPerMessage", budgetNumber(b.tool_calls_per_message, `${w}.tool_calls_per_message`));
    set("toolSecondsPerMessage", budgetNumber(b.tool_seconds_per_message, `${w}.tool_seconds_per_message`));
    out[id] = o;
  }
  return out;
}

/** The budget one lead runs under: the global values, with that lead's own fields on top. */
export function leadBudget(project: ProjectConfig, id: string): ProjectConfig["budget"] {
  return { ...project.budget, ...project.budget.lead[id] };
}

function schedLimit(v: unknown, what: string, dflt: number): number {
  const x = v ?? dflt;
  if (typeof x !== "number" || !Number.isInteger(x) || x < 1) throw new Error(`config: schedules.${what} must be a positive integer`);
  return x;
}

function checkTimezone(tz: string): string {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { throw new Error(`config: timezone must be an IANA zone (e.g. Asia/Tokyo), not ${tz}`); }
  return tz;
}

export function parseProject(text: string): ProjectConfig {
  const t = parse(text) as any;
  const m = req(t.matrix, "[matrix]");
  const backend = m.backend ?? "koushi";
  if (backend !== "koushi" && backend !== "appservice") throw new Error(`config: matrix.backend must be koushi or appservice, not ${backend}`);
  const appservice = backend === "appservice" ? parseAppservice(req(m.appservice, "[matrix.appservice]")) : undefined;
  const custom = t.models?.custom ? parseCustom(t.models.custom) : undefined;
  // Alternate providers of the same model: the agents pick whichever is off-peak at the time of the run (2026-12-07).
  const alternates = Array.isArray(t.models?.alternate) ? t.models.alternate.map((a: any) => parseCustom(a)) : [];
  // #252: [merge.review] and its [[merge.review.class]] entries.
  const mergeReview = (() => {
    const mr = t.merge?.review;
    if (mr === undefined) return undefined;
    if (typeof mr !== "object" || mr === null) throw new Error("config: [merge.review] must be a table");
    const strList = (v: unknown, what: string): string[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim())) throw new Error(`config: ${what} must be a list of strings`);
      return (v as string[]).map((x) => x.trim());
    };
    const klass = Array.isArray((mr as any).class) ? (mr as any).class : [];
    return {
      authorProviderMayReview: (mr as any).author_provider_may_review ?? true,
      defaultProviders: strList((mr as any).default_providers, "merge.review.default_providers"),
      ...(strList((mr as any).fallback_when_author_is_default, "merge.review.fallback_when_author_is_default").length
        ? { fallbackWhenAuthorIsDefault: strList((mr as any).fallback_when_author_is_default, "merge.review.fallback_when_author_is_default") } : {}),
      classes: klass.map((c: any, i: number) => {
        if (typeof c?.name !== "string" || !c.name.trim()) throw new Error(`config: merge.review.class[${i}] needs a name`);
        const providers = strList(c.providers, `merge.review.class ${c.name}.providers`);
        if (!providers.length) throw new Error(`config: merge.review.class ${c.name} needs providers`);
        const paths = strList(c.paths, `merge.review.class ${c.name}.paths`);
        if (!paths.length) throw new Error(`config: merge.review.class ${c.name} needs paths`);
        return { name: c.name.trim(), providers, paths, ...(strList(c.exclude, `merge.review.class ${c.name}.exclude`).length ? { exclude: strList(c.exclude, `merge.review.class ${c.name}.exclude`) } : {}), ...(strList(c.repositories, `merge.review.class ${c.name}.repositories`).length ? { repositories: strList(c.repositories, `merge.review.class ${c.name}.repositories`) } : {}) };
      }),
    };
  })();
  const unavailable = Array.isArray(t.models?.unavailable) ? t.models.unavailable.map((x: any) => { if (typeof x !== "string" || !x.trim()) throw new Error("config: models.unavailable must be provider ids"); return x.trim(); }) : [];
  const retired = (() => {
    const raw = t.models?.retired;
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new Error("config: models.retired must be a list of provider ids");
    return raw.map((x: any) => { if (typeof x !== "string" || !x.trim()) throw new Error("config: models.retired must be provider ids"); return x.trim(); });
  })();
  // #260: the reasoning level per wake kind. An unknown kind or level is refused at load, naming it.
  const reasoningByWake = (() => {
    const raw = t.models?.reasoning_by_wake;
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config: models.reasoning_by_wake must be a table of kind = level");
    const out: Record<string, ReasoningLevel> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!(WAKE_KINDS as readonly string[]).includes(k)) throw new Error(`config: models.reasoning_by_wake names unknown wake kind ${JSON.stringify(k)} (known: ${WAKE_KINDS.join(", ")})`);
      if (typeof v !== "string" || !(REASONING_LEVELS as readonly string[]).includes(v)) throw new Error(`config: models.reasoning_by_wake.${k} must be one of ${REASONING_LEVELS.join(", ")}, not ${JSON.stringify(v)}`);
      out[k] = v as ReasoningLevel;
    }
    return Object.keys(out).length ? out : undefined;
  })();
  const sessionAgents = (key: string): string[] | undefined => {
    const raw = (t.session as any)?.[key];
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw new Error(`config: [session] ${key} must be a list of agents (superagent, lead:<id>)`);
    return raw.map((x: any) => { if (typeof x !== "string" || !(x === "superagent" || /^lead:[\w.-]+$/.test(x))) throw new Error(`config: [session] ${key} entries must be superagent or lead:<id>, not ${JSON.stringify(x)}`); return x; });
  };
  const sessionEnabled = sessionAgents("enabled");
  const sessionBodyCacheKey = sessionAgents("body_cache_key");
  const sessionCompaction = (() => {
    const raw = (t.session ?? {}) as any;
    const limits = (o: any, at: string): Partial<CompactionLimits> => {
      const n = (key: string): number | undefined => {
        if (o[key] === undefined) return undefined;
        if (!Number.isInteger(o[key]) || o[key] <= 0) throw new Error(`config: ${at} ${key} must be a positive whole number of tokens, not ${JSON.stringify(o[key])}`);
        return o[key];
      };
      const compactAtTokens = n("compact_at_tokens"), keepTokens = n("keep_tokens");
      return { ...(compactAtTokens ? { compactAtTokens } : {}), ...(keepTokens ? { keepTokens } : {}) };
    };
    const all = limits(raw, "[session]");
    const agents: Record<string, Partial<CompactionLimits>> = {};
    if (raw.agents !== undefined && (typeof raw.agents !== "object" || Array.isArray(raw.agents))) throw new Error("config: [session.agents] must hold one table per agent");
    for (const [agent, o] of Object.entries(raw.agents ?? {})) {
      const at = `[session.agents.${JSON.stringify(agent)}]`;
      if (!(agent === "superagent" || /^lead:[\w.-]+$/.test(agent)) || typeof o !== "object" || o === null) throw new Error(`config: ${at} must be a table named superagent or lead:<id>`);
      for (const key of Object.keys(o)) if (key !== "compact_at_tokens" && key !== "keep_tokens") throw new Error(`config: ${at} has an unknown key ${JSON.stringify(key)}`);
      agents[agent] = limits(o, at);
    }
    const out = { all, agents };
    for (const agent of ["", ...Object.keys(agents)]) {
      const l = compactionLimits({ sessionCompaction: out }, agent), at = agent ? `[session.agents.${JSON.stringify(agent)}]` : "[session]";
      if (l.compactAtTokens < MIN_COMPACT_AT_TOKENS) throw new Error(`config: ${at} compact_at_tokens must be at least ${MIN_COMPACT_AT_TOKENS}: the system prompt and the tools count too`);
      if (l.keepTokens * 2 > l.compactAtTokens) throw new Error(`config: ${at} keep_tokens must be at most half of compact_at_tokens (${l.keepTokens} of ${l.compactAtTokens})`);
    }
    return Object.keys(all).length || Object.keys(agents).length ? out : undefined;
  })();
  const ownerMerge = (() => {
    const raw = t.owner_merge;
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw)) throw new Error("config: owner_merge must be a list of [[owner_merge]] tables");
    return raw.map((r: any) => {
      if (typeof r?.repo !== "string" || !(r.repo === "*" || /^[\w.-]+\/[\w.-]+$/.test(r.repo))) throw new Error(`config: owner_merge.repo must be owner/name or "*", not ${JSON.stringify(r?.repo)}`);
      if (r.authors_except !== undefined && (!Array.isArray(r.authors_except) || r.authors_except.some((x: any) => typeof x !== "string" || !x.trim()))) throw new Error("config: owner_merge.authors_except must be a list of GitHub logins");
      if (r.paths !== undefined && (!Array.isArray(r.paths) || r.paths.some((x: any) => typeof x !== "string" || !x.trim()))) throw new Error("config: owner_merge.paths must be a list of paths");
      if (r.message_after_head !== undefined && typeof r.message_after_head !== "boolean") throw new Error("config: owner_merge.message_after_head must be true or false");
      return { repo: r.repo, ...(Array.isArray(r.paths) && r.paths.length ? { paths: r.paths.map((x: string) => x.trim()) } : {}), ...(Array.isArray(r.authors_except) && r.authors_except.length ? { authorsExcept: r.authors_except.map((x: string) => x.trim()) } : {}), ...(r.message_after_head === true ? { messageAfterHead: true } : {}) };
    });
  })();
  const firstRead = (() => {
    const raw = (t as any).first_read;
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config: [first_read] must be a table");
    const model = req(raw.model, "first_read.model");
    let repos: string[] = ["*"];
    if (raw.repos !== undefined && raw.repos !== "*") {
      if (!Array.isArray(raw.repos) || !raw.repos.length || raw.repos.some((x: any) => typeof x !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(x))) throw new Error('config: first_read.repos must be "*" or a list of owner/name repositories');
      repos = raw.repos as string[];
    }
    const skip = raw.skip === undefined ? [] : raw.skip;
    if (!Array.isArray(skip) || skip.some((x: any) => typeof x !== "string" || !x.trim())) throw new Error("config: first_read.skip must be a list of path globs");
    const num = (v: unknown, what: string, dflt: number, positive: boolean) => {
      if (v === undefined) return dflt;
      if (typeof v !== "number" || !Number.isFinite(v) || (positive ? v <= 0 : v < 0)) throw new Error(`config: first_read.${what} must be a ${positive ? "positive" : "non-negative"} number`);
      return v;
    };
    return {
      model,
      repos,
      skip: (skip as string[]).map((x) => x.trim()),
      maxDiffKiB: num(raw.max_diff_kib, "max_diff_kib", 300, true),
      dailyCost: num(raw.daily_cost, "daily_cost", 5, false),
    };
  })();
  return {
    name: req(t.name, "name"),
    purpose: t.purpose ?? "",
    timezone: checkTimezone(t.timezone ?? "UTC"),
    repositories: t.repositories ?? [],
    ...(Array.isArray(t.issue_repos) && t.issue_repos.length ? { issueRepos: t.issue_repos.map((r: unknown) => { if (typeof r !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(r)) throw new Error(`config: issue_repos entries must be owner/name, not ${JSON.stringify(r)}`); return r; }) } : {}),
    ...(Array.isArray(t.implementation_kinds) && t.implementation_kinds.length ? { implementationKinds: t.implementation_kinds.map((x: unknown) => { if (typeof x !== "string" || !x.trim()) throw new Error(`config: implementation_kinds entries must be kind names, not ${JSON.stringify(x)}`); return x.trim(); }) } : {}),
    ...(Array.isArray(t.not_for_implementation) && t.not_for_implementation.length ? { notForImplementation: t.not_for_implementation.map((x: unknown) => { if (typeof x !== "string" || !x.trim()) throw new Error(`config: not_for_implementation entries must be kind names, not ${JSON.stringify(x)}`); return x.trim(); }) } : {}),
    model: req(t.models?.superagent ?? t.model ?? (custom && `${custom.provider}/${custom.model}`), "models.superagent"),
    ...(custom ? { custom } : {}),
    ...(alternates.length ? { alternates } : {}),
    ...(unavailable.length ? { unavailable } : {}),
    ...(retired.length ? { retired } : {}),
    ...(reasoningByWake ? { reasoningByWake } : {}),
    ...(sessionEnabled?.length ? { sessionEnabled } : {}),
    ...(sessionBodyCacheKey?.length ? { sessionBodyCacheKey } : {}),
    ...(sessionCompaction ? { sessionCompaction } : {}),
    ...(ownerMerge?.length ? { ownerMerge } : {}),
    ...(firstRead ? { firstRead } : {}),
    ...(() => {
      const raw = (t as any).bench;
      if (raw === undefined) return {};
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("config: [bench] must be a table");
      const host = raw.host === undefined ? undefined : req(raw.host, "bench.host");
      const lead = raw.lead === undefined ? undefined : req(raw.lead, "bench.lead");
      return { bench: { ...(host ? { host } : {}), ...(lead ? { lead } : {}) } };
    })(),
    ...(mergeReview ? { mergeReview } : {}),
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
      // 0 (or a negative) means no ceiling: the owner removed it on 2026-12-09 after the superagent spent its 5 USD cap
      // before noon and answered nothing for the rest of the day.
      dailyCost: t.budget?.daily_cost ?? 20,
      minIntervalSeconds: t.budget?.min_interval_seconds ?? 600,
      trickleSeconds: t.budget?.trickle_seconds ?? 3600,
      subagentsPerThreadPerDay: t.budget?.subagents_per_thread_per_day ?? 5,
      ...(t.budget?.project_daily_cost !== undefined ? { projectDailyCost: budgetNumber(t.budget.project_daily_cost, "budget.project_daily_cost") } : {}),
      lead: parseLeadBudgets(t.budget?.lead),
    },
    handoverFraction: t.handover_fraction ?? 0.5,
    idleMinutes: t.idle_minutes ?? 60,
    stall: {
      activeSilentHours: t.stall?.active_silent_hours ?? 6,
      // A step parked this long with no event is dropped by the program: the park was the reason it never moved (#124).
      parkMaxDays: t.stall?.park_max_days ?? 7,
      prReadyHours: t.stall?.pr_ready_hours ?? 6,
      ciRedHours: t.stall?.ci_red_hours ?? 1,
      instructionMinutes: t.stall?.instruction_minutes ?? 10,
      // #187: older than this, an open instruction is flagged stale in the context and a relay of it is re-checked.
      instructionStaleHours: t.stall?.instruction_stale_hours ?? 24,
      // #231: a question to the owner that has waited this long is reported (never delivered, unanswered, or settled).
      questionHours: t.stall?.question_hours ?? 3,
    },
    github: { members: parseMembers(t.github?.members), ...(typeof t.github?.owner === "string" && t.github.owner ? { owner: t.github.owner } : {}), ...(typeof t.github?.bot === "string" && t.github.bot ? { bot: t.github.bot } : {}), ...(Array.isArray(t.github?.verdict_authors) ? { verdictAuthors: (t.github!.verdict_authors as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) } : {}) },
    digestCron: t.digest?.schedule ?? "0 8 * * *",
    handoffNudge: t.budget?.handoff_nudge === true,
    schedules: {
      maxPerAgent: schedLimit(t.schedules?.max_per_agent, "max_per_agent", 10),
      scriptTimeoutSeconds: schedLimit(t.schedules?.script_timeout_seconds, "script_timeout_seconds", 60),
      scriptOutputBytes: schedLimit(t.schedules?.script_output_bytes, "script_output_bytes", 1024 * 1024),
    },
  };
}

function ownerOf(id: string, v: unknown): string {
  if (v === undefined) return "superagent";
  if (typeof v !== "string" || !OWNER_RE.test(v)) throw new Error(`config: schedule ${id}: owner must be "superagent" or "lead:<name>", not ${JSON.stringify(v)}`);
  return v;
}

export function parseSchedule(id: string, text: string): ScheduleJob {
  const t = parse(text) as any;
  return {
    id,
    name: t.name ?? id,
    owner: ownerOf(id, t.owner),
    schedule: req(t.schedule, `${id}: schedule`),
    gate: req(t.gate, `${id}: gate`),
    ...(t.prepare ? { prepare: String(t.prepare) } : {}),
    ...(t.subagent ? { subagent: String(t.subagent) } : {}),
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

/**
 * One `[kind.*]` as the plain grant sees it. `familyUse` says how a request that names only a family (`pi`, `claude-opus`)
 * may use the kind's slots (#269): unset = for everything; `reviews` = for reviews only, and first for them; `none` = never,
 * the kind has a purpose of its own (a GPU slot, a slot for difficult design) and must be asked for by its full name.
 */
export interface DispatchKindEntry { machine: string; slots: string[]; familyUse?: "reviews" | "none" }

/**
 * `[kind.*]` of `dispatch.toml`: machine and slot names — the one inventory the dispatcher runs from (#177). A file that
 * is missing or unreadable gives an empty map: the plain grant then leaves every request to the dispatch lane rather
 * than guess a slot.
 */
function readDispatchKinds(file: string): Record<string, DispatchKindEntry> {
  if (!existsSync(file)) return {};
  let t: any;
  try { t = parse(readFileSync(file, "utf8")); } catch { return {}; }
  const out: Record<string, DispatchKindEntry> = {};
  const kinds = t && typeof t === "object" ? (t as any).kind : undefined;
  if (!kinds || typeof kinds !== "object") return out;
  for (const [name, raw] of Object.entries(kinds)) {
    const k = raw as any;
    if (!k || typeof k !== "object") continue;
    const machine = typeof k.machine === "string" ? k.machine : "";
    const slots = (Array.isArray(k.slots) ? k.slots : [])
      .filter((x: unknown): x is string => typeof x === "string")
      .map((s: string) => (s.startsWith("@") && s.includes(":") ? s.slice(1, s.indexOf(":")) : s));
    if (!machine || !slots.length) continue;
    const use = k.family_use;
    out[name] = { machine, slots, ...(use === "reviews" || use === "none" ? { familyUse: use } : {}) };
  }
  return out;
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
  const leads: Record<string, LeadConfig> = {};
  for (const f of files(join(dir, "leads"), ".toml")) {
    const id = f.replace(/\.toml$/, "");
    leads[id] = parseLead(id, readFileSync(join(dir, "leads", f), "utf8"), project);
  }
  const machinesFile = join(dir, "machines.toml");
  const machines = existsSync(machinesFile) ? readFileSync(machinesFile, "utf8") : "";
  if (machines) { try { parse(machines); } catch (e) { throw new Error(`config: machines.toml is not valid TOML: ${(e as Error).message}`); } }
  const dispatchKinds = readDispatchKinds(join(dir, "dispatch.toml"));
  const rulesHash = rulesTreeHash(dir);
  const fingerprint = createHash("sha1")
    .update(JSON.stringify({ project, schedules, subagents, leads, machines, dispatchKinds, rulesHash }))
    .digest("hex");
  return { dir, project, rules, rulesHash, schedules, subagents, leads, machines, dispatchKinds, fingerprint };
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
  return { id, name: req(t.name, `${id}: name`), repos, upstream, model: req(t.model, `${id}: model`), askers: list(t.askers, "askers"), ...(t.account_id ? { accountId: String(t.account_id) } : {}), ...(t.queue !== undefined ? { queue: Number(t.queue) } : {}), ...(t.target_workers !== undefined ? { targetWorkers: Number(t.target_workers) } : {}),
    ...(t.user_id ? { userId: String(t.user_id) } : {}), ...(t.work_room ? { workRoom: String(t.work_room) } : {}), ...(t.listen ? { listen: String(t.listen) } : {}) };
}

/** `[budget.lead.<name>]` tables that name a lead with no `leads/<name>.toml`: they apply to nothing, so they are errors. */
export function unconfiguredLeadBudgets(dir: string, project: ProjectConfig): string[] {
  return Object.keys(project.budget.lead).filter((id) => !existsSync(join(dir, "leads", `${id}.toml`)));
}

/** One line per such table, for `--check` and for startup. */
export function leadBudgetProblems(dir: string, project: ProjectConfig): string[] {
  return unconfiguredLeadBudgets(dir, project).map((id) => `config: [budget.lead.${id}] names a lead that is not configured (no ${join(dir, "leads", `${id}.toml`)}); it applies to nothing`);
}

/** Load `leads/<id>.toml` of a configuration directory. */
export function loadLead(dir: string, id: string, project: ProjectConfig): LeadConfig {
  if (!ID.test(id)) throw new Error(`config: not a lead name: ${id}`);
  const file = join(dir, "leads", `${id}.toml`);
  if (!existsSync(file)) throw new Error(`config: no lead ${id} (expected ${file})`);
  return parseLead(id, readFileSync(file, "utf8"), project);
}

/**
 * The work room the superagent writes job threads into. The project's `matrix.work_room`, if set; else the room of the
 * lead named, else the work room of the only lead that has one. With several leads and no project room, the lead must be named.
 */
/**
 * #258: the forms an agent names a lead by — the id (`tensor4all-core`), `lead:tensor4all-core`, the lead's own name
 * (`lead-tensor4all-core`, its name in `leads/*.toml`), and its Matrix user (`@lead-tensor4all-core:server`). All four mean
 * the same lead; a tool that takes a lead uses this and says which ids exist when it does not know the one it was given.
 */
export function leadIdOf(cfg: Pick<LoadedConfig, "leads">, name: string | undefined): string | undefined {
  const raw = String(name ?? "").trim();
  if (!raw) return undefined;
  const bare = raw.startsWith("@") ? raw.slice(1).split(":")[0] : raw;
  const candidates = [raw, bare, bare.replace(/^lead:/, ""), bare.replace(/^lead-/, "")];
  for (const c of candidates) if (cfg.leads[c]) return c;
  // The lead's `name` field (`lead-tensor4all-core`) as configured, in case the id and the name differ.
  for (const [id, l] of Object.entries(cfg.leads)) if (l.name === bare) return id;
  return undefined;
}

export function workRoomFor(cfg: Pick<LoadedConfig, "project" | "leads">, lead?: string): string {
  if (lead) {
    const id = leadIdOf(cfg, lead);
    const l = id ? cfg.leads[id] : undefined;
    if (!l) throw new Error(`no such lead: ${lead} (known: ${Object.keys(cfg.leads).sort().join(", ")})`);
    const r = l.workRoom ?? cfg.project.matrix.workRoom;
    if (!r) throw new Error(`lead ${l.id} has no work room (work_room in leads/${l.id}.toml)`);
    return r;
  }
  if (cfg.project.matrix.workRoom) return cfg.project.matrix.workRoom;
  const rooms = [...new Set(Object.values(cfg.leads).flatMap((l) => (l.workRoom ? [l.workRoom] : [])))];
  if (rooms.length === 1) return rooms[0];
  throw new Error(rooms.length ? `this project has several work rooms: name the lead (${Object.values(cfg.leads).filter((l) => l.workRoom).map((l) => l.id).join(", ")})` : "this project has no work room (work_room in project.toml or in a lead's file)");
}

/** Every room the superagent listens in besides the owner's: the project's work room and the leads' own. */
export const workRoomsOf = (cfg: Pick<LoadedConfig, "project" | "leads">): string[] =>
  [...new Set([cfg.project.matrix.workRoom, ...Object.values(cfg.leads).map((l) => l.workRoom)].filter((r): r is string => !!r))];

/** A lead's Matrix user id with the appservice backend: its own `user_id`, else `@<name>:<the server of matrix.appservice.user_id>`. */
export function leadUserId(project: ProjectConfig, lead: LeadConfig): string | undefined {
  const a = project.matrix.appservice;
  if (!a) return undefined;
  return lead.userId ?? `@${lead.name}:${a.userId.slice(a.userId.indexOf(":") + 1)}`;
}

/**
 * Problems in the schedules that parse but cannot work: an owner that is no configured lead, a subagent role that does
 * not exist or does not return text, a gate or prepare that is not well formed or names no file. One line each, for
 * `--check` (which fails on any) and for startup (which logs them; such a job is not run).
 */
export function scheduleProblems(cfg: LoadedConfig): string[] {
  const out: string[] = [];
  for (const s of cfg.schedules) {
    const w = `config: schedule ${s.id}:`;
    if (s.owner.startsWith("lead:") && !cfg.leads[s.owner.slice(5)]) out.push(`${w} owner ${s.owner} is not a configured lead (no leads/${s.owner.slice(5)}.toml)`);
    if (s.subagent) {
      const role = cfg.subagents[s.subagent];
      if (!role) out.push(`${w} subagent ${s.subagent} is not a role (no subagents/${s.subagent}.toml)`);
      else if (role.result !== "text") out.push(`${w} subagent ${s.subagent} returns a review, which needs a PR; a job needs a role whose result is "text"`);
    }
    for (const [what, spec] of [["gate", s.gate], ["prepare", s.prepare]] as const) {
      if (!spec) continue;
      try {
        const ref = parseGateRef(spec);
        if (ref.kind === "config" && !existsSync(join(cfg.dir, "gates", ref.name))) out.push(`${w} ${what} ${ref.name} is not a framework gate and there is no gates/${ref.name}`);
        if (ref.kind === "memory") out.push(`${w} ${what} ${spec.split(/\s/)[0]}: a script of an agent's memory is for jobs the agent makes itself, not for the configuration`);
      } catch (e) { out.push(`${w} ${what}: ${(e as Error).message}`); }
    }
  }
  return out;
}
