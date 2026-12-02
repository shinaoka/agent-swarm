import { CostWindow, ProjectConfig } from "./config.js";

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

/** The cost function for the project's custom model (undefined: the provider's own cost is used). */
export function costFnFor(custom: ProjectConfig["custom"]): ((usage: TokenUsage, at: number) => number) | undefined {
  if (!custom) return undefined;
  return (usage, at) => costOf(usage, at, custom.cost, custom.costWindows ?? []);
}
