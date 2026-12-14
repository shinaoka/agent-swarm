import type { GithubApi } from "./github.js";

/**
 * An implementation request that names an issue the owner has not marked `ai-ready` (#151). The owner decides what gets
 * the label; the worker's own AGENTS.md then refuses to implement it and ends the turn with no change, so the slot and
 * the turn are spent on a request that could not proceed. The program refuses here instead, before a worker starts.
 */
export interface NotReady {
  repo: string;
  n: number;
  labels: string[];
}

/** The issue references in an implementation brief: `Closes #123`, `owner/repo#123`, `issue #123`. */
export function issueRefs(text: string): Array<{ repo?: string; n: number }> {
  const out: Array<{ repo?: string; n: number }> = [];
  const seen = new Set<string>();
  const re = /(?<![\w/])(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d{1,7})\b/g;
  for (const m of String(text ?? "").matchAll(re)) {
    const key = `${m[1] ?? ""}#${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...(m[1] ? { repo: m[1] } : {}), n: Number(m[2]) });
  }
  return out;
}

/**
 * Which of the issue references in `text` are not `ai-ready`. A number that cannot be read (a PR number, a deleted issue,
 * a rate-limited call) is skipped rather than refused: the gate is for an issue the owner has decided about, not for an
 * answer this program cannot get. A repository that does not use the label at all has no issue carrying it, and a request
 * that names an issue there is refused like any other — that is the safe direction, and the message says which label.
 */
export async function missingAiReady(gh: Pick<GithubApi, "issue">, repo: string, text: string): Promise<NotReady[]> {
  const out: NotReady[] = [];
  for (const ref of issueRefs(text)) {
    const r = ref.repo ?? repo;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) continue;
    const issue = await gh.issue(r, ref.n).catch(() => undefined);
    if (!issue) continue;
    if (issue.labels.includes("ai-ready")) continue;
    out.push({ repo: r, n: ref.n, labels: issue.labels });
  }
  return out;
}

/** The refusal text a worker request gets at the lane, naming the issue, its labels, and what the lead can do. */
export function aiReadyRefusal(missing: NotReady[]): string {
  const who = missing.map((m) => `${m.repo}#${m.n} (${m.labels.length ? `labels: ${m.labels.join(", ")}` : "no labels"})`).join("; ");
  return `refused: ${who} ${missing.length === 1 ? "is" : "are"} not ai-ready: the program does not start an implementation worker on an issue the owner has not marked ai-ready. Ask the owner for the label, or pick an ai-ready issue; do not resend the same request with the same brief (the worker would end its turn without a line).`;
}
