import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CustomModel } from "./config.js";

/**
 * A provider's health, kept so the switch can be automatic: a provider listed in `models.unavailable` is probed every few
 * hours with a four-token request, and one that answers comes back into the choice without anyone editing a file
 * (owner, 2026-12-11: "once unavailable, just knock on it every six hours").
 *
 * The probe is deliberately tiny and rare: it exists to notice that a quota reset, not to measure anything.
 */
export interface ProviderHealth {
  /** When it was last probed, ISO. */
  at: string;
  ok: boolean;
  /** What the endpoint said when it was not ok (first 200 characters). */
  why?: string;
}

const FILE = "provider-health.json";
/** How often a provider that is out of the choice is knocked on. */
export const PROBE_EVERY_MS = 6 * 3600_000;

export function readHealth(stateDir: string): Record<string, ProviderHealth> {
  try { return JSON.parse(readFileSync(join(stateDir, FILE), "utf8")) as Record<string, ProviderHealth>; } catch { return {}; }
}

export function writeHealth(stateDir: string, h: Record<string, ProviderHealth>): void {
  try { writeFileSync(join(stateDir, FILE), JSON.stringify(h, null, 1)); } catch { /* best effort */ }
}

/** One minimal completion against the provider. A 200 is healthy; anything else is not, and `why` says what came back. */
export async function probeProvider(c: CustomModel, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<ProviderHealth> {
  const key = env[c.apiKeyEnv];
  if (!key) return { at: now.toISOString(), ok: false, why: `${c.apiKeyEnv} is not set` };
  const body = { model: c.model, messages: [{ role: "user", content: "ok" }], max_tokens: 4 };
  try {
    const res = await fetch(`${c.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(c.headers ?? {}) },
      body: JSON.stringify(body),
    });
    if (res.ok) return { at: now.toISOString(), ok: true };
    const text = (await res.text().catch(() => "")).slice(0, 200);
    return { at: now.toISOString(), ok: false, why: `HTTP ${res.status}: ${text}` };
  } catch (e) {
    return { at: now.toISOString(), ok: false, why: (e as Error).message.slice(0, 200) };
  }
}

/** Providers that are listed as unavailable but answered a probe recently enough to be tried again. */
export function recovered(h: Record<string, ProviderHealth>, unavailable: string[], now: Date = new Date(), retired: string[] = []): string[] {
  const gone = new Set(retired.map((x) => x.toLowerCase()));
  return unavailable.filter((p) => {
    if (gone.has(p.toLowerCase())) return false; // #304: retired is never brought back by a probe
    const s = h[p.toLowerCase()] ?? h[p];
    if (!s?.ok) return false;
    return now.getTime() - Date.parse(s.at) < PROBE_EVERY_MS;
  });
}

/**
 * #304: the recovered-provider list both the superagent and the leads use, from the shared probe file and the project's
 * two lists. `unavailable` is quota-gone (a healthy probe brings it back); `retired` is the owner's move away (never probed,
 * never brought back, also when a healthy result for it is still stored).
 */
export function usableAgainFor(project: { unavailable?: string[]; retired?: string[] }, health: Record<string, ProviderHealth>, now: Date = new Date()): string[] {
  const retired = project.retired ?? [];
  const gone = new Set(retired.map((x) => x.toLowerCase()));
  const listed = (project.unavailable ?? []).filter((x) => !gone.has(x.toLowerCase()));
  return recovered(health, listed, now, retired);
}
