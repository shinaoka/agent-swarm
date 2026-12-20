/**
 * A near-duplicate of an open issue (#213): the lead opened cpueinsum-rs#129 while #128, waiting for the owner's
 * `ai-ready` decision, was open for the same follow-up. The program now refuses a new issue that shares a parent
 * reference (the same #80, #126…) and title terms with an open issue, so a second issue cannot route around the pending
 * decision; the refusal names the open issue and the step that waits on it.
 */
export interface OpenIssueLike {
  number: number;
  title: string;
  body?: string;
}

const STOP = new Set([
  "the", "and", "for", "with", "from", "into", "onto", "over", "not", "but", "all", "are", "was", "were", "has", "have",
  "its", "one", "two", "out", "per", "via", "use", "used", "using", "new", "add", "fix", "issue", "issues", "follow", "up",
  "of", "to", "in", "on", "at", "by", "as", "is", "be", "do", "does", "a", "an", "or", "if", "it", "we", "you", "they",
  "them", "their", "there", "here", "when", "then", "than", "so", "no", "this", "that", "these", "those", "after", "before",
  "more", "most", "less", "least", "must", "should", "can", "will", "would", "could", "make", "made", "get", "set", "only",
]);

/** The issue numbers a text references (`#80`, `#126`). */
export function issueRefs(text: string | undefined): Set<number> {
  const out = new Set<number>();
  for (const m of String(text ?? "").matchAll(/(?:^|[^\w])#(\d+)\b/g)) out.add(Number(m[1]));
  return out;
}

/** The meaningful words of a title, lowercase (`FITTED_ROWS` → `fitted_rows`); numbers and filler are dropped. */
export function titleTerms(title: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const m of String(title ?? "").toLowerCase().matchAll(/[a-z0-9_]{3,}/g)) {
    const t = m[0];
    if (/^\d+$/.test(t) || STOP.has(t)) continue;
    out.add(t);
  }
  return out;
}

export interface DuplicateIssue {
  issue: OpenIssueLike;
  /** Why it is the same work: the shared parent reference and/or the title terms, in the refusal's words. */
  why: string;
}

/**
 * The open issue this new issue would duplicate: the same parent reference and at least two shared title terms, or an
 * issue the new text names explicitly with at least one shared title term. Undefined when there is none.
 */
export function findDuplicateOpenIssue(newIssue: { title: string; body?: string }, open: OpenIssueLike[]): DuplicateIssue | undefined {
  const refs = issueRefs(`${newIssue.title}\n${newIssue.body ?? ""}`);
  const terms = titleTerms(newIssue.title);
  let best: (DuplicateIssue & { score: number }) | undefined;
  for (const x of open) {
    const xRefs = issueRefs(`${x.title}\n${x.body ?? ""}`);
    const xTerms = titleTerms(x.title);
    const sharedRefs = [...refs].filter((n) => n !== x.number && xRefs.has(n));
    const sharedTerms = [...terms].filter((t) => xTerms.has(t));
    const named = refs.has(x.number);
    const duplicate = (sharedRefs.length > 0 && sharedTerms.length >= 2) || (named && sharedTerms.length >= 1);
    if (!duplicate) continue;
    const why = [
      sharedRefs.length ? `same parent ${sharedRefs.map((n) => `#${n}`).join(", ")}` : "",
      named ? `names #${x.number}` : "",
      `shared title terms: ${sharedTerms.slice(0, 5).join(", ")}`,
    ].filter(Boolean).join("; ");
    const score = sharedRefs.length * 10 + sharedTerms.length + (named ? 5 : 0);
    if (!best || score > best.score) best = { issue: x, why, score };
  }
  return best ? { issue: best.issue, why: best.why } : undefined;
}
