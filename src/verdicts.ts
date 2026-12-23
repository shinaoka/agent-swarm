/**
 * "Is there a verdict at this head?" — one answer for the three places that ask it (`review_post`, the review-worker
 * duplicate check, and the merge gate). The loose version counted any comment that mentioned the head and the word
 * "approve", so a status report ("waiting for the approve at 49ab34af") blocked the real verdict (issue #72).
 *
 * A comment is a verdict only when it carries both lines the project's reviewers are told to write:
 *   Verdict: APPROVE | REJECT | CHANGES_REQUESTED
 *   Head reviewed: <sha>      (or "Head: <sha>")
 * and that sha is the head being asked about. A GitHub review counts when its commit is the head. A recorded verdict
 * counts when its head is the head.
 */
export type VerdictKind = "approve" | "reject" | "changes_requested" | "comment";

/**
 * The trusted authors for one repository (#189): the App (and [github] verdict_authors) always; when this process has no
 * App token for the owner — an App-less repository such as AtelierArith, where the program itself posts as the host's
 * personal login — that login is the posting path there and counts too. `undefined` when no App is configured at all.
 */
export function trustedVerdictAuthors(github: { bot?: string; owner?: string; verdictAuthors?: string[] } | undefined, appTokenForOwner: boolean): string[] | undefined {
  const base = verdictAuthors(github);
  if (!base || appTokenForOwner) return base;
  const owner = github?.owner?.trim().toLowerCase();
  if (owner && !base.includes(owner)) return [...base, owner];
  return base;
}

/**
 * The logins whose verdict comments and reviews count (#189): the deployment's GitHub App (`[github] bot`, written either
 * as the slug or `slug[bot]`), plus any explicit `[github] verdict_authors`. `undefined` when nothing is configured: a
 * project without an App cannot tell its own agents' posts apart, and the old behaviour (any author) stands.
 */
export function verdictAuthors(github: { bot?: string; verdictAuthors?: string[] } | undefined): string[] | undefined {
  const out = new Set<string>();
  for (const a of github?.verdictAuthors ?? []) if (a.trim()) out.add(a.trim().toLowerCase());
  const b = github?.bot?.trim().toLowerCase();
  if (b) { out.add(b); out.add(`${b}[bot]`); }
  return out.size ? [...out] : undefined;
}

const VERDICT_LINE = /^[ \t>*_#-]*Verdict[ \t]*:[ \t]*(APPROVE|REJECT|CHANGES[ _]REQUESTED)\b/im;
const HEAD_LINE = /^[ \t>*_#-]*(?:Head(?:[ \t]+reviewed)?|Reviewed[ \t]+head)[ \t]*:[ \t]*`?([0-9a-f]{7,40})`?/im;
/**
 * The head written on the verdict's own line: `Verdict: APPROVE 905c32f7…`. The repository's xreview-labels gate reads the
 * head from this line in one form (#212: `Verdict: APPROVE <40-hex>` or `Verdict: APPROVE at <40-hex>`); `at head <sha>`,
 * a short sha or a head only on a separate `Head reviewed:` line is not read there. The same form is required here so the
 * program and the repository's gate cannot disagree.
 */
const VERDICT_WITH_HEAD = /^[ \t>*_#-]*Verdict[ \t]*:[ \t>*_]*(APPROVE|REJECT|CHANGES[ _]REQUESTED)\b[ \t>*_]*(?:at[ \t]+)?`?([0-9a-f]{40})`?/im;

/** The gate's verdict line: up to three spaces, optional bold, `VERDICT:`, optional bold, the kind, then the tail. */
const GATE_VERDICT_LINE = /^ {0,3}(?:\*\*|__)?Verdict(?:\*\*|__)?[ \t]*:[ \t]*(?:\*\*|__)?(APPROVE|REJECT|CHANGES[ _]REQUESTED)(?:(?:\*\*|__)(?!\w)|\b)([^\n]*)$/i;

/**
 * The head on the Verdict line exactly as the repository's xreview-labels workflow binds it (#212): the tail must begin
 * with whitespace and optional `at`, then the 40-hex head, and the line must carry exactly that one 40-hex token.
 */
export function verdictGateHead(body: string): string | undefined {
  let found: string | undefined;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    const m = GATE_VERDICT_LINE.exec(line);
    if (!m) continue;
    const tail = m[2] ?? "";
    const bound = /^[ \t]+(?:at[ \t]+)?([0-9a-f]{40})\b/i.exec(tail);
    const hexes = tail.match(/\b[0-9a-f]{40}\b/gi) ?? [];
    found = bound && hexes.length === 1 ? bound[1].toLowerCase() : undefined;
  }
  return found;
}

/** The word the Verdict line carries for a parsed kind. */
export const verdictKindWord = (k: VerdictKind): "APPROVE" | "REJECT" | "CHANGES_REQUESTED" =>
  k === "approve" ? "APPROVE" : k === "reject" ? "REJECT" : "CHANGES_REQUESTED";

/**
 * Put the head on the Verdict line in the gate's form (#212) for a non-provisional verdict body: `Verdict: <KIND> <head>`,
 * adding a `Head reviewed:` line when there is none. A provisional verdict is left as written (it never counts); two
 * Verdict lines or a verdict naming another head are refused.
 */
export function gateVerdictBody(body: string, head: string): { ok: true; body: string } | { ok: false; why: string } {
  const kind = verdictKind(body);
  if (!kind || verdictProvisional(body)) return { ok: true, body };
  const lines = String(body).split("\n");
  const at = lines.map((l, i) => (/^[ \t>*_#-]*Verdict[ \t]*:/i.test(l) ? i : -1)).filter((i) => i >= 0);
  if (at.length > 1) return { ok: false, why: "the body has more than one Verdict line: post one verdict per review" };
  const named = verdictHead(body);
  if (named && !sameHead(named, head)) return { ok: false, why: `the Verdict names ${named}, not the current head ${head}: review the current head` };
  const gate = verdictGateHead(body);
  if (gate && sameHead(gate, head)) return { ok: true, body };
  if (!at.length) return { ok: true, body };
  lines[at[0]] = `Verdict: ${verdictKindWord(kind)} ${head}`;
  let out = lines.join("\n");
  if (!/^[ \t>*_#-]*Head(?:[ \t]+reviewed)?[ \t]*:/im.test(out)) {
    const next = out.split("\n");
    next.splice(at[0] + 1, 0, `Head reviewed: ${head}`);
    out = next.join("\n");
  }
  return { ok: true, body: out };
}

export const verdictKind = (body: string): VerdictKind | undefined => {
  const m = VERDICT_LINE.exec(body ?? "");
  if (!m) return undefined;
  const k = m[1].toUpperCase().replace(/[ _]/g, "_");
  return k === "APPROVE" ? "approve" : k === "REJECT" ? "reject" : "changes_requested";
};

/** The head a verdict comment says it read, or undefined when it names none. */
export const verdictHead = (body: string): string | undefined => {
  const m = HEAD_LINE.exec(body ?? "");
  if (m) return m[1].toLowerCase();
  // `Verdict: APPROVE <sha>` names the head on the verdict's line (three PRs were refused while carrying exactly this, #117).
  const same = VERDICT_WITH_HEAD.exec(body ?? "");
  return same ? same[2].toLowerCase() : undefined;
};

export const sameHead = (a: string, b: string) => a === b || (a.length >= 7 && b.startsWith(a)) || (b.length >= 7 && a.startsWith(b));

/**
 * A verdict a review that was cut short marked provisional (#198), e.g. `Verdict: CHANGES_REQUESTED (provisional —
 * review truncated)`: the marker is on the Verdict line. It never counts as the head's verdict, so a full review can
 * replace it at the same head (and the merge gate waits for that full verdict).
 */
export const verdictProvisional = (body: string): boolean => {
  const line = String(body ?? "").split("\n").find((l) => /^[ \t>*_#-]*Verdict[ \t]*:/i.test(l)) ?? "";
  return /\bprovisional\b|\btruncated\b/i.test(line);
};

export type CarryRule = "merge-of-main" | "docs-only" | "diff-checked";

/** A verdict carried over from the head that was actually reviewed (#172), named in the verdict comment. */
export interface VerdictCarry {
  /** The head the earlier APPROVE verdict was written against. */
  from: string;
  rule: CarryRule;
  /** diff-checked: who read the diff (the lead itself). */
  checkedBy?: string;
}

const CARRY_FROM = /^[ \t>*_#-]*Carried[ \t]+from[ \t]*:[ \t]*`?([0-9a-f]{7,40})`?/im;
const CARRY_RULE = /^[ \t>*_#-]*Carry[ \t]+rule[ \t]*:[ \t]*(merge-of-main|docs-only|diff-checked|[123])\b/im;
const CARRY_BY = /^[ \t>*_#-]*(?:Diff[ \t]+checked[ \t]+by|Checked[ \t]+by)[ \t]*:[ \t]*([^\n]+)/im;

/**
 * The carry markers of a verdict comment: `Carried from: <head>` and `Carry rule: merge-of-main|docs-only|diff-checked`
 * (the rules may be written 1/2/3), plus `Diff checked by:` for rule 3. None without both the head and the rule.
 */
export function verdictCarry(body: string): VerdictCarry | undefined {
  const from = CARRY_FROM.exec(body ?? "")?.[1];
  const raw = CARRY_RULE.exec(body ?? "")?.[1]?.toLowerCase();
  if (!from || !raw) return undefined;
  const rule: CarryRule = raw === "1" || raw === "merge-of-main" ? "merge-of-main" : raw === "2" || raw === "docs-only" ? "docs-only" : "diff-checked";
  const by = CARRY_BY.exec(body ?? "")?.[1]?.trim();
  return { from: from.toLowerCase(), rule, ...(by ? { checkedBy: by } : {}) };
}

export interface VerdictAtHead {
  kind: VerdictKind;
  by: string;
  /** `comment`, `review` or `ledger`: where it was found. */
  source: "comment" | "review" | "ledger";
  /** Set when the verdict comment carries a verdict over from another head (#172): `pr_merge` verifies the rule. */
  carry?: VerdictCarry;
}

/**
 * The verdict at `head`, if any. Comments must name the head; a review counts by its commit; a recorded verdict by its
 * head. Nothing else counts — a body that mentions the head and the word "approve" is a report, not an approval.
 */
export function verdictAtHead(
  head: string,
  d: {
    comments?: Array<{ author: string; body: string; at?: string }>;
    reviews?: Array<{ author: string; commit: string; state?: string; body?: string; at?: string }>;
    recorded?: Array<{ head: string; by: string; verdict: string }>;
    /** #189: when given, only these logins' comments/reviews count (the ledger records are the program's own and always count). */
    trusted?: string[];
  },
): VerdictAtHead | undefined {
  // #189: a verdict is a post by the swarm's own posting path (the App token: review-post / reviewer subagents / carry).
  // A `Verdict: APPROVE` comment by the owner's personal account (the token a worker could reach) is not one; fail closed.
  const trusted = d.trusted?.map((x) => x.toLowerCase());
  const byTrusted = (a: string) => !trusted || trusted.includes(String(a ?? "").toLowerCase());
  // #245: the **newest** verdict at the head decides. All agents share one posting account, so an earlier CHANGES_REQUESTED
  // and a later APPROVE at the same head come from the same author; returning the first match kept the old rejection and a
  // corrected verdict could never clear it without a new head. Comments arrive oldest first (GitHub's own order).
  let bestAt = Number.NEGATIVE_INFINITY;
  let bestV: VerdictAtHead | undefined;
  const newer = (at: number | undefined, v: VerdictAtHead) => {
    const t = at === undefined ? bestAt : at;
    if (!bestV || t >= bestAt) { bestAt = t; bestV = v; }
  };
  for (const c of d.comments ?? []) {
    if (!byTrusted(c.author)) continue;
    if (verdictProvisional(c.body)) continue; // #198: a provisional verdict is not the head's verdict
    const kind = verdictKind(c.body);
    const named = verdictHead(c.body);
    if (kind && named && sameHead(named, head)) {
      const carry = verdictCarry(c.body);
      newer((c as { at?: string }).at ? Date.parse((c as { at?: string }).at!) || 0 : undefined, { kind, by: c.author, source: "comment", ...(carry ? { carry } : {}) });
    }
  }
  if (bestV) return bestV;
  for (const r of d.reviews ?? []) {
    if (!byTrusted(r.author)) continue;
    if (verdictProvisional(r.body ?? "")) continue; // #198
    if (!r.commit || !sameHead(r.commit.toLowerCase(), head)) continue;
    const kind = verdictKind(r.body ?? "") ?? (r.state === "APPROVED" ? "approve" : r.state === "CHANGES_REQUESTED" ? "changes_requested" : undefined);
    if (kind) newer((r as { at?: string }).at ? Date.parse((r as { at?: string }).at!) || 0 : undefined, { kind, by: r.author, source: "review" });
  }
  if (bestV) return bestV;
  for (const v of d.recorded ?? []) if (v.head && sameHead(v.head.toLowerCase(), head)) return { kind: v.verdict as VerdictKind, by: v.by, source: "ledger" };
  return undefined;
}

/**
 * The repository's own `verdict at head` check, when it runs (the shared `xreview-labels.yml` in `tensor4all/.github`).
 * GitHub is then the authority on "is there a verdict at this head": the check passes only when the verdict comment names
 * the head, which is exactly the predicate below, and it is the one the merge gate must agree with (#81).
 */
export const VERDICT_CHECK = /verdict[ _-]*(at[ _-]*head|check)/i;

export const verdictCheck = (runs: Array<{ name: string; bucket: string }> | undefined): { state: "pass" | "fail" | "pending" } | undefined => {
  const r = (runs ?? []).find((x) => VERDICT_CHECK.test(x.name));
  if (!r) return undefined;
  return { state: r.bucket === "pass" ? "pass" : r.bucket === "fail" ? "fail" : "pending" };
};
