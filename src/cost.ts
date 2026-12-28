import { CostWindow, CustomModel, ProjectConfig } from "./config.js";

export interface TokenUsage { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface Rates { input: number; output: number; cacheRead: number; cacheWrite: number }

/** The rates in effect at `at` (UTC): the matching window, else the base rates. */
export function ratesAt(base: Rates, windows: CostWindow[], at: number): Rates {
  const d = new Date(at);
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  const day = d.getUTCDay();
  const w = windows.find((x) => (!x.days || x.days.includes(day)) && (x.from <= x.to ? minutes >= x.from && minutes < x.to : minutes >= x.from || minutes < x.to));
  return w ? { input: w.input, output: w.output, cacheRead: w.cacheRead, cacheWrite: w.cacheWrite } : base;
}

/** The cost of one assistant message, in USD: each token kind at its rate for the time it was spent (per million). */
export function costOf(usage: TokenUsage, at: number, base: Rates, windows: CostWindow[] = []): number {
  const r = ratesAt(base, windows, at);
  return (usage.input * r.input + usage.output * r.output + usage.cacheRead * r.cacheRead + usage.cacheWrite * r.cacheWrite) / 1e6;
}

/**
 * #307: the cost function for the **provider that answered**. The project configures rates per provider (custom and
 * alternates); a call is priced with the rates and price windows of its own provider. A provider without configured rates
 * returns undefined, and the caller uses the cost of the message (pi-ai priced it with the same model rates).
 */
export function costFnFor(project: Pick<ProjectConfig, "custom" | "alternates">): ((usage: TokenUsage, at: number, provider?: string) => number | undefined) | undefined {
  if (!project.custom) return undefined;
  const byProvider = new Map<string, CustomModel>();
  for (const c of [project.custom, ...(project.alternates ?? [])]) if (c) byProvider.set(c.provider.toLowerCase(), c);
  return (usage, at, provider) => {
    const c = byProvider.get(String(provider ?? "").toLowerCase());
    if (!c) return undefined;
    return costOf(usage, at, c.cost, c.costWindows ?? []);
  };
}
