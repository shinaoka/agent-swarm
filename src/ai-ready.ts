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

/**
 * The issue the work is **on**, not every issue the brief mentions (#156). On 2026-12-15 the gate refused 20 of 28 requests
 * because a brief cited a merged PR or a background issue as context. Only the target counts: the `Closes`/`Fixes`/`Resolves`
 * lines (what the PR will close), never a bare `#n` of prose. A caller that knows the step's handle can pass it as well.
 */
export function issueRefs(text: string, target?: { repo?: string; n: number }): Array<{ repo?: string; n: number }> {
  const out: Array<{ repo?: string; n: number }> = [];
  const seen = new Set<string>();
  if (target?.n) { out.push({ ...(target.repo ? { repo: target.repo } : {}), n: target.n }); seen.add(`${target.repo ?? ""}#${target.n}`); }
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?#(\d{1,7})\b/gi;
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
export async function missingAiReady(gh: Pick<GithubApi, "issue">, repo: string, text: string, target?: { repo?: string; n: number }): Promise<NotReady[]> {
  const out: NotReady[] = [];
  for (const ref of issueRefs(text, target)) {
    const r = ref.repo ?? repo;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) continue;
    const issue = await gh.issue(r, ref.n).catch(() => undefined);
    if (!issue) continue;
    // A pull request or a closed issue is not a decision to implement something: a merged PR cited as data must not refuse
    // the request (#156). Only an open issue can need the label.
    if ((issue as { isPullRequest?: boolean }).isPullRequest || issue.state === "closed") continue;
    if (issue.labels.includes("ai-ready")) continue;
    out.push({ repo: r, n: ref.n, labels: issue.labels });
  }
  return out;
}

/**
 * A review, not an implementation (#155): the ai-ready label authorizes implementation, and a review is the only thing an
 * agent can do on a draft or a PR whose decision is pending. A step kind `review`, a `review_passed` condition, or a brief
 * that says it only reads and reports is a review.
 */
export function reviewOnly(text: string, step?: { kind?: string; doneWhen?: string }): boolean {
  if (step?.kind === "review" || step?.doneWhen === "review_passed") return true;
  const b = String(text ?? "");
  // The old list was too narrow: a brief that asks for a review and forbids changes ("This is a review, not an
  // implementation. Do not change code…", "独立レビュー … push・merge はしない") was refused as an implementation on a
  // label-less issue (#176). A review says what it is and forbids writing; an implementation asks for a change.
  if (/\b(review[- ]only|no push|do not push|don't push|no commits?|do not commit|don't commit|no code changes?|do not (change|edit|modify|touch) (the )?(code|files?|branch)|don't (change|edit|modify|touch) (the )?(code|files?|branch)|do not post (the |a )?verdict|verdict (in|to) the (job )?thread|review,? not an implementation|this is a review)\b/i.test(b)) return true;
  if (/push[・,、]?\s*merge[^。\n]{0,20}しない|投稿はしない|コードを(変|触|書)/.test(b)) return true;
  // A review that asks for a verdict/report and forbids changing anything (the same statement in other words).
  return /\breview|レビュー\b|\bjudge\b|判定/i.test(b) && /\b(do not|don't|no)\b[^\n]{0,30}\b(change|edit|modify|push|commit|write)\b|(変更|変更|編集|push|commit)[^。\n]{0,10}しない/i.test(b);
}

/** The refusal text a worker request gets at the lane, naming the issue, its labels, and what the lead can do. */
export function aiReadyRefusal(missing: NotReady[]): string {
  const who = missing.map((m) => `${m.repo}#${m.n} (${m.labels.length ? `labels: ${m.labels.join(", ")}` : "no labels"})`).join("; ");
  return `refused: ${who} ${missing.length === 1 ? "is" : "are"} not ai-ready: the program does not start an implementation worker on an issue the owner has not marked ai-ready. Ask the owner for the label, or pick an ai-ready issue; do not resend the same request with the same brief (the worker would end its turn without a line).`;
}
