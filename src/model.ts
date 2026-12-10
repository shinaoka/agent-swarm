import { Model, getApiProviders, getModel } from "@mariozechner/pi-ai";
import { CustomModel } from "./config.js";

/** The environment variable each custom model's key comes from, by the Model object built for it. */
const keyEnv = new WeakMap<object, string>();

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
    ...(c.thinkingFormat ? { compat: { thinkingFormat: c.thinkingFormat as any } } : {}),
  };
  keyEnv.set(m, c.apiKeyEnv);
  return m;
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
  if (!m) throw new Error(`unknown model "${spec}": use provider/model-id as pi-ai knows it, or describe it in [models.custom]`);
  return m;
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
export function chooseCustom(primary: CustomModel | undefined, alternates: CustomModel[] = [], now: Date = new Date(), unavailable: string[] = []): CustomModel | undefined {
  const all = [primary, ...alternates].filter(Boolean) as CustomModel[];
  if (all.length < 2) return primary;
  // A provider whose quota is gone answers 429 whatever the clock says: it is not a candidate at all (#90 follow-up,
  // 2026-12-10: opencode-go's monthly limit stopped the whole swarm while ollama-cloud was healthy).
  const down = new Set(unavailable.map((x) => x.toLowerCase()));
  const usable = all.filter((c) => !down.has(c.provider.toLowerCase()));
  if (!usable.length) return primary; // nothing is known-good: try the configured one rather than fail here
  const off = usable.find((c) => !atPeak(c, now));
  return off ?? usable[0];
}

/** A provider's quota is gone (HTTP 429 and the gateway's words): no clock choice can fix that, only a switch or a reset. */
export const isQuotaError = (text: string | undefined): boolean =>
  !!text && /GoUsageLimitError|usage limit reached|quota|HTTP 429|rate limit exceeded|insufficient_quota/i.test(text);
