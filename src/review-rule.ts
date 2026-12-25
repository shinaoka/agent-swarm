import type { ProjectConfig } from "./config.js";

/**
 * #252: the project's rule about who may give the final review. The class of a PR comes from **the files it changes**, not
 * from what a verdict says, so a numerical source file cannot pass as a document because the reviewer said "docs only".
 */
export interface ReviewClass {
  name: string;
  providers: string[];
  /** Glob patterns: `docs/**`, `**\/*.md`. A file outside every pattern puts the PR in the default rule. */
  paths: string[];
  exclude?: string[];
  repositories?: string[];
}

export interface ReviewRule {
  /** When false, the provider that wrote the PR does not review it. */
  authorProviderMayReview: boolean;
  defaultProviders: string[];
  fallbackWhenAuthorIsDefault?: string[];
  classes: ReviewClass[];
}

/**
 * #273: one name per provider in the rule. The pi wrapper is the OpenAI subscription and records `openai-codex`; a rule that
 * says `openai` must accept it (and the reverse), or the rule can never be met by any worker.
 */
export function canonicalProvider(p: string): string {
  const v = String(p ?? "").toLowerCase();
  if (v.includes("openai") || v === "codex" || v.includes("gpt")) return "openai";
  if (v.includes("anthropic") || v.includes("claude")) return "anthropic";
  if (v.includes("google") || v.includes("gemini") || v.includes("agy") || v.includes("antigravity")) return "google";
  if (v.includes("deepseek") || v.includes("fireworks")) return "deepseek";
  return v;
}

/**
 * The provider a worker kind writes for: the names `[merge.review]` uses (`openai`, `anthropic`, `google`, `deepseek`).
 * A GPT slot is openai, a claude slot anthropic, an agy slot google, a DeepSeek slot deepseek.
 */
export function providerOfKind(kind: string): string {
  const k = String(kind ?? "").toLowerCase();
  if (k.includes("deepseek") || k.includes("fireworks")) return "deepseek";
  if (k.startsWith("claude")) return "anthropic";
  if (k.startsWith("agy") || k.includes("gemini")) return "google";
  if (k.startsWith("pi")) return "openai";
  return k;
}

/** A minimal glob: `**` spans directories, `*` stays inside one, a trailing `/**` takes everything under it. */
function globToRe(g: string): RegExp {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") { out += ".*"; i++; if (g[i + 1] === "/") i++; } else out += "[^/]*";
    } else if ("/\\+?^$.()[]{}|".includes(c)) out += `\\${c}`;
    else out += c;
  }
  return new RegExp(`^${out}$`);
}

const matchesAny = (file: string, patterns: string[] | undefined): boolean => !!patterns?.some((p) => globToRe(p).test(file));

/** Which class a change belongs to: every file must be inside the class's paths (and none of its excludes). */
export function reviewClassOf(rule: ReviewRule | undefined, repo: string, files: string[]): ReviewClass | undefined {
  if (!rule || !files.length) return undefined;
  const repoName = repo.split("/").pop() ?? repo;
  for (const c of rule.classes) {
    if (c.repositories?.length && !c.repositories.some((r) => globToRe(r).test(repoName))) continue;
    const ok = files.every((f) => matchesAny(f, c.paths) && !matchesAny(f, c.exclude));
    if (ok) return c;
  }
  return undefined;
}

/**
 * The providers that may review this change. `authorProviders` are the providers of the workers that wrote it; a person's PR
 * has none, and the default rule applies.
 */
export function reviewProviders(rule: ReviewRule | undefined, o: { repo: string; files: string[]; authorProviders: string[] }): { providers: string[]; why: string; klass?: ReviewClass } {
  if (!rule) return { providers: [], why: "no merge.review rule" };
  const klass = reviewClassOf(rule, o.repo, o.files);
  // #273: compare canonical names on both sides (`openai-codex` is `openai`).
  const allowed = (klass ? klass.providers : rule.defaultProviders).map(canonicalProvider);
  const authors = [...new Set(o.authorProviders.filter(Boolean).map(canonicalProvider))];
  if (rule.authorProviderMayReview || !authors.length) {
    return { providers: allowed, why: klass ? `the change is ${klass.name} (${allowed.join(", ")})` : `the default rule (${allowed.join(", ")})`, ...(klass ? { klass } : {}) };
  }
  // The author's provider may not review: the others of the allowed set, or the fallback when the author is the default one.
  const rest = allowed.filter((p) => !authors.includes(p));
  if (rest.length) return { providers: rest, why: `the author's provider (${authors.join(", ")}) may not review; ${klass ? klass.name : "default"}: ${rest.join(", ")}`, ...(klass ? { klass } : {}) };
  // #252 (owner, 2026-12-25): source code written by GPT may be approved by Claude or Gemini. The fallback therefore applies
  // under the default rule too, when every author is inside the allowed set (the author is the default provider). When the
  // authors span several providers, the remaining set is what is left of the fallback — empty means the owner decides.
  const fallbackProviders = (rule.fallbackWhenAuthorIsDefault ?? []).map(canonicalProvider);
  const fallback = klass
    ? fallbackProviders.filter((p) => !authors.includes(p))
    : authors.every((a) => allowed.includes(a))
      ? fallbackProviders.filter((p) => !authors.includes(p))
      : [];
  return { providers: fallback, why: klass ? `the ${klass.name} providers are all the author's (${authors.join(", ")}); fallback: ${fallback.join(", ") || "none"}` : `the default provider ${authors.join(", ")} wrote it, and it may not review itself (no fallback for a ${"source"} change)`, ...(klass ? { klass } : {}) };
}
