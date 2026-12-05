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
export function resolveModel(spec: string, custom?: CustomModel, env: NodeJS.ProcessEnv = process.env): Model<any> {
  if (custom && spec === customSpec(custom)) return buildCustomModel(custom, env);
  const i = spec.indexOf("/");
  const m = i > 0 ? (getModel as any)(spec.slice(0, i), spec.slice(i + 1)) : undefined;
  if (!m) throw new Error(`unknown model "${spec}": use provider/model-id as pi-ai knows it, or describe it in [models.custom]`);
  return m;
}
