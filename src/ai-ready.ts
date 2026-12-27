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
  /** #299: another issue the request text named (`Closes #n`) that is not the step's issue, and so was not checked. */
  note?: string;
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
  // #299: when the step's handle names an issue, that issue is the one the check reads. The `Closes #n` lines in the request
  // text are instructions for the PR body and can be examples ("a line `Closes #3433`-style: exactly `Closes #3429`"):
  // reading them refused a request whose step's issue was ai-ready.
  const refs = target?.n ? [{ ...(target.repo ? { repo: target.repo } : {}), n: target.n }] : issueRefs(text);
  const mentioned = target?.n ? issueRefs(text).filter((m) => m.n !== target.n || (!!m.repo && !!target.repo && m.repo !== target.repo)) : [];
  for (const ref of refs) {
    const r = ref.repo ?? repo;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) continue;
    const issue = await gh.issue(r, ref.n).catch(() => undefined);
    if (!issue) continue;
    // A pull request or a closed issue is not a decision to implement something: a merged PR cited as data must not refuse
    // the request (#156). Only an open issue can need the label.
    if ((issue as { isPullRequest?: boolean }).isPullRequest || issue.state === "closed") continue;
    if (issue.labels.includes("ai-ready")) continue;
    out.push({
      repo: r, n: ref.n, labels: issue.labels,
      ...(mentioned.length ? { note: `the step's handle names ${target!.repo ?? r}#${target!.n}: that is the issue checked; the text also names ${mentioned.map((m) => `${m.repo ?? r}#${m.n}`).join(", ")}, which is not the step's issue and was not checked` } : {}),
    });
  }
  return out;
}

/**
 * A review, not an implementation (#155): the ai-ready label authorizes implementation, and a review is the only thing an
 * agent can do on a draft or a PR whose decision is pending. A step kind `review`, a `review_passed` condition, or a brief
 * that says it only reads and reports is a review.
 */
export function reviewOnly(text: string, step?: { kind?: string; doneWhen?: string; brief?: string }): boolean {
  if (step?.kind === "review" || step?.doneWhen === "review_passed") return true;
  const b = String(text ?? "");
  const brief = String(step?.brief ?? "");
  // 1) wording that says the task is a review: not "review" + "do not merge" (an implementation's details cite reviews
  // and forbid merges — reading that as a review skipped the gate for thousands of implementation requests).
  const stated = /\b(review[- ]only|this is a review|review,? not an implementation|verdict[- ]only|verdict format|(the )?lead posts the verdict|report (the |a )?verdict|verdict must be posted|verdict (in|to) (this |the )?(job )?thread|do not post (anything )?(on|to) github|post nothing to github|nothing to github|no github (writes?|posts?)|edits nothing)\b/i.test(`${brief}\n${b}`)
    || /役割は[^\n]{0,20}レビュー(だけ|のみ)|レビュー(だけ|のみ)|(レビュー|判定)[^\n]{0,80}(投稿|push|編集|変更|merge)[^\n]{0,20}(しない|禁止)/i.test(`${brief}\n${b}`);
  if (stated) return true;
  // 2) the lead's own brief asks for a review or a judgement and forbids changing things. Only the brief counts here:
  //    an implementation's details say "do not push to main" while the task is to write and open a PR.
  //    A brief that opens with Review / Re-review / Verdict and names a PR or a head is a review request.
  if (/^(re-?review|review|independent review|cross-provider review|verdict|judge|判定|レビュー|独立レビュー)/i.test(brief.trim()) && /\bPR\b|#\d+|pull request|\bhead\b|\bverdict\b|レビュー/i.test(brief)) return true;
  const saysReview = /\b(review|verdict|judge)\b|レビュー|判定/i.test(brief);
  const forbids = /\b(no push|do not push|don't push|no commits?|do not commit|don't commit|no code changes?|do not (change|edit|modify|touch) (the )?(code|files?|branch)|don't (change|edit|modify|touch) (the )?(code|files?|branch)|no new pr|do not open a (new )?pr)\b/i.test(brief)
    || /(push|編集|変更|投稿)[^。\n]{0,20}しない/i.test(brief);
  return saysReview && forbids;
}

/** The refusal text a worker request gets at the lane, naming the issue, its labels, and what the lead can do. */
export function aiReadyRefusal(missing: NotReady[]): string {
  const who = missing.map((m) => `${m.repo}#${m.n} (${m.labels.length ? `labels: ${m.labels.join(", ")}` : "no labels"})`).join("; ");
  const notes = [...new Set(missing.map((m) => m.note).filter((x): x is string => !!x))];
  return `refused: ${who} ${missing.length === 1 ? "is" : "are"} not ai-ready: the program does not start an implementation worker on an issue the owner has not marked ai-ready. Ask the owner for the label, or pick an ai-ready issue; do not resend the same request with the same brief (the worker would end its turn without a line).${notes.length ? ` (${notes.join("; ")})` : ""}`;
}
