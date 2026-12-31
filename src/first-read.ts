import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathMatches } from "./owner-merge.js";

/**
 * #323: a first read of every new PR (and of a new head) by a cheap model, without a worker. The program starts one
 * read-only `first_read` subagent run on the configured model; the answer is a list of findings (file, line, failing
 * input, severity) or "none" — never a verdict, never posted to GitHub. It goes to the lead as one message and the lead
 * puts it into the worker's / final reviewer's brief. A read is skipped when the model's provider equals the author's
 * (the model family of the worker that wrote the PR), when the PR only touches `skip` paths, when the diff is over
 * `max_diff_kib`, or when today's `daily_cost` is spent. A head that was read is not read again.
 */
export interface FirstReadConfig {
  /** `provider/model-id` (a configured provider serves any model id: `fireworks/accounts/fireworks/models/glm-5p3-flash`) */
  model: string;
  /** `["*"]` or the repositories to read */
  repos: string[];
  /** path globs: a PR that only touches these is not read */
  skip: string[];
  maxDiffKiB: number;
  dailyCost: number;
}

export interface FirstReadState {
  v: 1;
  /** when the first read started to look at new PRs (ISO): the PRs already open then are recorded, not read */
  since?: string;
  /** `repo#pr` → the head that was read (or why it was skipped); a new head is read again */
  reads: Record<string, { head: string; at: string; skipped?: string }>;
  /** UTC day → dollars spent by first reads */
  spent: Record<string, number>;
}

export const FIRST_READ_FILE = "first-read.json";

export function readFirstReadState(dir: string | undefined): FirstReadState {
  const empty: FirstReadState = { v: 1, reads: {}, spent: {} };
  if (!dir) return empty;
  try {
    const s = JSON.parse(readFileSync(join(dir, FIRST_READ_FILE), "utf8")) as FirstReadState;
    if (!s || s.v !== 1 || typeof s.reads !== "object" || typeof s.spent !== "object") return empty;
    return { v: 1, ...(typeof s.since === "string" && s.since ? { since: s.since } : {}), reads: s.reads ?? {}, spent: s.spent ?? {} };
  } catch { return empty; }
}

export function writeFirstReadState(dir: string | undefined, s: FirstReadState): void {
  if (!dir) return;
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, FIRST_READ_FILE), JSON.stringify(s)); } catch { /* best effort */ }
}

export function firstReadAppliesTo(cfg: FirstReadConfig, repo: string): boolean {
  return cfg.repos.includes("*") || cfg.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
}

/** The model family of a model id (the same families `worker-kinds.ts` uses for worker kinds, plus the other cheap models). */
export function modelIdFamily(model: string): string {
  const m = String(model ?? "").toLowerCase();
  if (/deepseek/.test(m)) return "pi-deepseek";
  if (/glm/.test(m)) return "glm";
  if (/kimi/.test(m)) return "kimi";
  if (/gpt|openai|codex/.test(m)) return "pi-gpt";
  if (/sonnet/.test(m)) return "claude-sonnet";
  if (/opus/.test(m)) return "claude-opus";
  if (/gemini|agy/.test(m)) return "agy";
  if (/qwen/.test(m)) return "qwen";
  return "unknown";
}

/** Only the `skip` paths were touched: no read. */
export function onlySkippedPaths(paths: string[], skip: string[]): boolean {
  return paths.length > 0 && skip.length > 0 && paths.every((p) => skip.some((g) => pathMatches(p, g)));
}

/**
 * The findings text must never read as a verdict: verdict lines are dropped and the two verdict words are never
 * upper-case (the program never posts this text anywhere, and the verdict parser does not read lane messages).
 */
export function sanitizeFirstRead(text: string): string {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:#+\s*)?(Verdict|Head reviewed)\s*:/i.test(l))
    .map((l) => l.replace(/\bAPPROVED?\b/g, "approve").replace(/\bCHANGES[_ ]REQUESTED\b/gi, "changes requested"))
    .join("\n")
    .trim();
}

export function firstReadTask(o: { repo: string; pr: number; title?: string; author?: string; head: string; prevHead?: string; prevFindings?: string }): string {
  return [
    `First read (not a verdict) of ${o.repo}#${o.pr}${o.title ? ` "${o.title}"` : ""}${o.author ? ` by ${o.author}` : ""} at head ${o.head}.`,
    `Read the PR (pr_read) and the files it touches (repo_read), check the CI status if useful. Look for blocking problems: correctness, tests, API, a misleading docs/CHANGELOG.`,
    `Answer with a findings list only: one line per finding, "file:line — what is wrong and the failing input — severity blocking|minor". If nothing blocks, answer "none".`,
    `Do not approve or reject anything: the word approve (upper case) and changes_requested must not appear, and post nothing to GitHub.`,
    ...(o.prevHead && o.prevHead !== o.head ? [`The previous head ${o.prevHead} was read already${o.prevFindings ? `; its findings were:\n${o.prevFindings}` : ""}. Read only what changed since then.`] : []),
  ].join("\n");
}

/** The message a lead receives for a read (one message, clearly not a verdict). */
export function firstReadReport(o: { repo: string; pr: number; head: string; findings: string }): string {
  return `First read of ${o.repo}#${o.pr} at ${o.head.slice(0, 8)} (findings only, NOT a verdict — never post it as one; put it into the repair worker's or the final reviewer's brief):\n${sanitizeFirstRead(o.findings) || "(no answer)"}`;
}
