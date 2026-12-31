import { Model, getApiProviders, getModel } from "@mariozechner/pi-ai";
import { createHash } from "node:crypto";
import { CustomModel } from "./config.js";

/** The environment variable each custom model's key comes from, by the Model object built for it. */
const keyEnv = new WeakMap<object, string>();
/** #300: the session-affinity settings of the custom model that was built, by the Model object. */
const sessionMeta = new WeakMap<object, { sessionAffinity: boolean; sessionHeader?: string }>();

/** The spec (`provider/model-id`) a custom model answers to. */
export const customSpec = (c: CustomModel): string => `${c.provider}/${c.model}`;

/**
 * Build the Model pi-ai's transport expects from `[models.custom]`. Nothing is read from pi's own
 * `~/.pi/agent/models.json`; the key is read from the environment variable the configuration names.
 */
export function buildCustomModel(c: CustomModel, env: NodeJS.ProcessEnv = process.env): Model<any> {
  const apis = getApiProviders().map((p) => p.api as string);
  if (!apis.includes(c.api)) {
    throw new Error(`config: models.custom.api "${c.api}" is not a registered pi-ai transport (known: ${apis.sort().join(", ")})`);
  }
  if (!env[c.apiKeyEnv]) throw new Error(`config: models.custom.api_key_env: environment variable ${c.apiKeyEnv} is not set`);
  const m: Model<any> = {
    id: c.model, name: c.model, api: c.api as any, provider: c.provider, baseUrl: c.baseUrl,
    // A model with a thinking format can reason, and the transport then sends the "disabled" form when no effort is
    // asked for: without this the endpoint reasons by default and the agents pay output tokens for it.
    reasoning: c.thinkingFormat ? true : c.reasoning, input: c.input, cost: c.cost, contextWindow: c.contextWindow, maxTokens: c.maxTokens,
    ...(c.headers ? { headers: c.headers } : {}),
    ...(c.thinkingFormat || c.sessionAffinity ? { compat: { ...(c.thinkingFormat ? { thinkingFormat: c.thinkingFormat as any } : {}), ...(c.sessionAffinity ? { sendSessionAffinityHeaders: true } : {}) } } : {}),
    // #260: on the openai thinking format pi-ai sends nothing for the off level unless the model maps it; without the map
    // a run that asks for "off" would leave the endpoint reasoning by default (Ollama Cloud: default level high).
    ...(c.thinkingOffValue ? { thinkingLevelMap: { off: c.thinkingOffValue } } : {}),
  };
  keyEnv.set(m, c.apiKeyEnv);
  sessionMeta.set(m, { sessionAffinity: !!c.sessionAffinity, ...(c.sessionHeader ? { sessionHeader: c.sessionHeader } : {}) });
  return m;
}

/**
 * #300: the session key of one agent, the same for all its runs and different between agents: a hash of the project and the
 * agent name, with no room, thread or person in it. The provider routes the prompt cache by it, so one agent's runs (and
 * the shared prefix of system prompt, rules and memory) stay on one replica.
 */
export function agentSessionKey(project: string, agent: string): string {
  return createHash("sha256").update(`${project}\n${agent}`).digest("hex").slice(0, 32);
}

/**
 * #300: what a run sends as its session id for **the model that answers**: the agent's key when that provider asks for one
 * (`session_affinity`) or has a header of its own (`session_header`), and the header only for the provider that configures it.
 * A provider with neither (Ollama Cloud) gets neither.
 */
export function sessionIdFor(model: Model<any>, agentKey: string): { sessionId: string; sessionHeader?: string } | undefined {
  const m = sessionMeta.get(model);
  if (!m || (!m.sessionAffinity && !m.sessionHeader)) return undefined;
  return { sessionId: agentKey, ...(m.sessionHeader ? { sessionHeader: m.sessionHeader } : {}) };
}

/** The API key for a custom model, or undefined for a model pi-ai resolves itself. */
export function customApiKey(m: Model<any>, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = keyEnv.get(m);
  return name ? env[name] : undefined;
}

/** `provider/model-id` to a Model: the custom model when the spec names it, else pi-ai's registry. */
export function resolveModel(spec: string, custom?: CustomModel, env: NodeJS.ProcessEnv = process.env, alternates: CustomModel[] = []): Model<any> {
  // A spec may name the *model* only ("deepseek-v4.1-flash"), which every alternate serves: the chosen provider answers.
  const hit = [custom, ...alternates].filter(Boolean).find((c) => spec === customSpec(c!) || spec === c!.model);
  if (hit) return buildCustomModel(hit, env);
  const i = spec.indexOf("/");
  const m = i > 0 ? (getModel as any)(spec.slice(0, i), spec.slice(i + 1)) : undefined;
  if (m) return m;
  // #323: a model pi-ai does not know, named with a configured provider (a first read on another model of that provider,
  // e.g. `fireworks/accounts/fireworks/models/glm-5p3-flash`): that provider's custom settings are used with this id. A
  // model pi-ai knows still comes from pi-ai (a custom model keeps the proxy only for its own model id).
  if (i > 0) {
    const prov = spec.slice(0, i).toLowerCase();
    const base = [custom, ...alternates].filter(Boolean).find((c) => c!.provider.toLowerCase() === prov);
    if (base) return buildCustomModel({ ...base, model: spec.slice(i + 1) }, env);
  }
  throw new Error(`unknown model "${spec}": use provider/model-id as pi-ai knows it, or describe it in [models.custom]`);
}

/** UTC weekday hour bands ([[from, to), …]) that mean "this provider is at peak now". */
export function atPeak(c: CustomModel, now: Date = new Date()): boolean {
  if (!c.peakUtc?.length) return false;
  const day = now.getUTCDay(); // 0 = Sunday
  if (day === 0 || day === 6) return false; // the peak prices are weekdays only
  const h = now.getUTCHours();
  return c.peakUtc.some(([from, to]) => h >= from && h < to);
}

/**
 * The provider to use now: the one that is off-peak. `primary` wins when both are (its rates are the ones the config
 * documents), and a peak on both takes the primary as well rather than failing a run.
 */
export function chooseCustom(primary: CustomModel | undefined, alternates: CustomModel[] = [], now: Date = new Date(), unavailable: string[] = [], usableAgain: string[] = [], retired: string[] = []): CustomModel | undefined {
  const all = [primary, ...alternates].filter(Boolean) as CustomModel[];
  if (all.length < 2) return primary;
  // A provider whose quota is gone answers 429 whatever the clock says: it is not a candidate at all (#90 follow-up,
  // 2026-12-10: opencode-go's monthly limit stopped the whole swarm while ollama-cloud was healthy).
  // `usableAgain` is the automatic half: a provider whose quota was gone and that answered the six-hourly probe comes back
  // without anyone editing the list (owner, 2026-12-11).
  const back = new Set(usableAgain.map((x) => x.toLowerCase()));
  const gone = new Set(retired.map((x) => x.toLowerCase()));
  const down = new Set(unavailable.map((x) => x.toLowerCase()).filter((x) => !back.has(x)));
  // #304: a retired provider is never chosen, whatever a stored probe says ("a healthy result is stored" is not a choice).
  const usable = all.filter((c) => !down.has(c.provider.toLowerCase()) && !gone.has(c.provider.toLowerCase()));
  if (!usable.length) return primary; // nothing is known-good: try the configured one rather than fail here
  const off = usable.find((c) => !atPeak(c, now));
  return off ?? usable[0];
}

/** A provider's quota is gone (HTTP 429 and the gateway's words): no clock choice can fix that, only a switch or a reset. */
export const isQuotaError = (text: string | undefined): boolean =>
  !!text && /GoUsageLimitError|usage limit reached|quota|HTTP 429|rate limit exceeded|insufficient_quota/i.test(text);

/**
 * The provider every program uses right now, from one place: the agents (superagent and leads) call this, and
 * `deploy/bin/provider-check.sh` compares the workers' answer with it. `reason` says why, so a mismatch is readable
 * (#2026-12-11: the switch was applied to the superagent only and the leads silently ran on the exhausted provider).
 */
/** The provider and model id a run will use right now, for the startup log: the usage page names the model, and a stale pin is
 * invisible without it (2026-12-27: the agents ran `deepseek-v4.1-flash:1017` for weeks because the untagged name resolved to
 * the October snapshot). */
export function providerLabel(cfg: { custom?: CustomModel; alternates?: CustomModel[]; unavailable?: string[]; retired?: string[]; usableAgain?: string[] }, now: Date = new Date()): string {
  const c = chooseCustom(cfg.custom, cfg.alternates ?? [], now, cfg.unavailable ?? [], cfg.usableAgain ?? [], cfg.retired ?? []);
  return c ? `${c.provider}/${c.model}` : "(no configured provider)";
}

export function providerPlan(
  cfg: { custom?: CustomModel; alternates?: CustomModel[]; unavailable?: string[]; retired?: string[]; usableAgain?: string[] },
  now: Date = new Date(),
): { provider: string; reason: "off-peak" | "unavailable-skip" | "only-choice" | "primary" } {
  const primary = cfg.custom;
  const all = [primary, ...(cfg.alternates ?? [])].filter(Boolean) as CustomModel[];
  const back = new Set((cfg.usableAgain ?? []).map((x) => x.toLowerCase()));
  const gone = new Set((cfg.retired ?? []).map((x) => x.toLowerCase()));
  // #304: the provider named here is the one with recovered providers honoured and retired providers excluded.
  const down = new Set([...(cfg.unavailable ?? []).map((x) => x.toLowerCase()).filter((x) => !back.has(x)), ...gone]);
  const chosen = chooseCustom(primary, cfg.alternates ?? [], now, cfg.unavailable ?? [], cfg.usableAgain ?? [], cfg.retired ?? []);
  if (!chosen) return { provider: "(none)", reason: "primary" };
  if (all.length < 2) return { provider: chosen.provider, reason: "only-choice" };
  if (down.size && all.every((c) => down.has(c.provider.toLowerCase()))) return { provider: chosen.provider, reason: "primary" };
  if (down.has(chosen.provider.toLowerCase())) return { provider: chosen.provider, reason: "primary" };
  const others = all.filter((c) => !down.has(c.provider.toLowerCase()));
  const skipped = others.some((c) => down.has(c.provider.toLowerCase()));
  if (!atPeak(chosen, now)) return { provider: chosen.provider, reason: skipped ? "unavailable-skip" : "off-peak" };
  return { provider: chosen.provider, reason: "primary" };
}

/**
 * Resolve a model spec so that **no consumer can name an exhausted provider**: a spec like `opencode-go/model` (a subagent
 * role's `model`, written once and forgotten) is rewritten to the bare model when its provider is unavailable, and the
 * per-run chooser answers it. Every program resolves through here, which is what makes one switch enough (#2026-12-11: the
 * reviewer and liaison roles kept `opencode-go/...` and their runs died on the 429 while everything else had switched).
 */
export function resolveWithPlan(
  spec: string,
  cfg: { custom?: CustomModel; alternates?: CustomModel[]; unavailable?: string[]; retired?: string[]; usableAgain?: string[] },
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Model<any> {
  const chosen = chooseCustom(cfg.custom, cfg.alternates ?? [], now, cfg.unavailable ?? [], cfg.usableAgain ?? [], cfg.retired ?? []);
  const i = spec.indexOf("/");
  // A **bare** name (`deepseek-v4.1-flash`) is the project's model, not a provider: every configured provider serves it and
  // the run's choice answers it. Providers spell it differently (`deepseek/deepseek-v4.1-flash` for Command Code), so
  // matching the name against the alternates would pick whichever spelling happened to agree — the bug that kept the
  // agents on ollama-cloud after Command Code became the primary (2026-12-11).
  if (i <= 0) return chosen ? buildCustomModel(chosen, env) : resolveModel(spec, undefined, env);
  const named = spec.slice(0, i);
  const down = new Set([...(cfg.unavailable ?? []).map((x) => x.toLowerCase()).filter((x) => !new Set((cfg.usableAgain ?? []).map((v: string) => v.toLowerCase())).has(x)), ...(cfg.retired ?? []).map((x) => x.toLowerCase())]);
  // `provider/model` names a provider on purpose: honour it, unless that provider is out of quota, in which case the run's
  // choice answers it (a subagent role must not pin an exhausted provider).
  if (down.has(named.toLowerCase())) return chosen ? buildCustomModel(chosen, env) : resolveModel(spec, undefined, env);
  return resolveModel(spec, chosen, env, cfg.alternates ?? []);
}
