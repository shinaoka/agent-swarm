/**
 * #238: who produced a review verdict. Cross-provider review is the swarm's control (implementation by one provider,
 * audit by another), and until now the model was free text the worker wrote: a verdict headed "gpt adversarial review"
 * was produced by an agy session running Gemini, and the merge gate could not tell. The program now writes the line
 * itself from what the runner was actually started with, and `pr_merge` reads it instead of the prose.
 */
export interface VerdictProvenance {
  /** The worker (a slot name) or `subagent:<id>`, or `lead:<name>` for a carried verdict. */
  worker: string;
  /** The worker kind (`agy-evo`, `claude-sonnet-mac`, …) when the program knows it. */
  kind?: string;
  /** The CLI family that produced it: agy, claude, pi. */
  cli: string;
  /** The provider family: anthropic, google, openai, deepseek, … */
  provider: string;
  /** The model id as the runner was started with it. */
  model: string;
  /** The dispatch job (worker request) the verdict belongs to, when there is one. */
  job?: string;
}

/** The one line the program writes into a verdict body. The prose in the body is never read for this. */
export const PROVENANCE_PREFIX = "Reviewed by:";

export function formatProvenance(p: VerdictProvenance): string {
  const who = `${p.worker}${p.kind ? ` (${p.kind})` : ""}`;
  const what = [p.cli, p.provider, p.model].filter(Boolean).join("/");
  return `${PROVENANCE_PREFIX} ${who}: ${what}${p.job ? ` [job ${p.job}]` : ""}`;
}

/** The provenance line of a body, or undefined when the program did not write one. */
export function provenanceOf(body: string | undefined): VerdictProvenance | undefined {
  for (const raw of String(body ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(PROVENANCE_PREFIX)) continue;
    const rest = line.slice(PROVENANCE_PREFIX.length).trim();
    // `<worker> (<kind>): <cli>/<provider>/<model>[ [job <id>]]` — the model may contain spaces and parentheses
    // ("Gemini Neon (High)"), so the job marker is split off first and the model takes the remainder.
    const jobM = /\s*\[job\s+(\S+)\]\s*$/.exec(rest);
    const job = jobM?.[1];
    const core = jobM ? rest.slice(0, jobM.index).trim() : rest;
    const m = /^(\S+)(?:\s+\(([^)]*)\))?:\s*([^/\s]+)\/([^/\s]+)\/(.+)$/.exec(core);
    if (!m) continue;
    return { worker: m[1], ...(m[2] ? { kind: m[2] } : {}), cli: m[3], provider: m[4], model: m[5].trim() || "unknown", ...(job ? { job } : {}) };
  }
  return undefined;
}

/** The provider family of a CLI/model pair, for kinds that name the model by an alias (`opus`, `sonnet`, `Gemini …`). */
export function providerFamily(cli: string, model: string): string {
  const c = cli.toLowerCase();
  const m = model.toLowerCase();
  if (c === "agy") return "google";
  if (c === "claude") return "anthropic";
  if (c === "pi") return m.includes("deepseek") || /^deepseek/.test(m) ? "deepseek" : "openai";
  if (m.includes("gemini")) return "google";
  if (m.includes("claude") || m.includes("opus") || m.includes("sonnet") || m.includes("haiku")) return "anthropic";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("gpt") || m.includes("o3") || m.includes("o4")) return "openai";
  return c || "unknown";
}

/** The provider family of a worker kind (`agy-evo` → google, `claude-sonnet-mac` → anthropic, `pi-deepseek-evo` → deepseek). */
export function kindProvider(kind: string | undefined): string | undefined {
  const k = (kind ?? "").toLowerCase();
  if (!k) return undefined;
  if (k.startsWith("agy")) return "google";
  if (k.startsWith("claude")) return "anthropic";
  if (k.startsWith("pi-deepseek") || k.includes("deepseek")) return "deepseek";
  if (k.startsWith("pi")) return "openai";
  return undefined;
}

/**
 * Whether a verdict's producer is a different provider from the implementation's. `impl` may be unknown (no worker
 * record): then the verdict is accepted *as recorded* and the caller says so.
 */
export function crossProvider(verdict: VerdictProvenance, impl?: { kind?: string; provider?: string }): { ok: boolean; why: string } {
  const got = verdict.provider || providerFamily(verdict.cli, verdict.model);
  const implProvider = impl?.provider ?? kindProvider(impl?.kind);
  if (!implProvider) return { ok: true, why: `the implementation's provider is not recorded for this step, so the review stands as produced by ${got}` };
  if (got === implProvider) return { ok: false, why: `the review was produced by ${got} (${verdict.cli}/${verdict.model}), the same provider that implemented it (${implProvider}): a cross-provider review needs another provider` };
  return { ok: true, why: `${got} reviewed ${implProvider} work` };
}
