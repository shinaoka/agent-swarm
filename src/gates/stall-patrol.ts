import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { GithubApi } from "../github.js";
import { reposArg } from "./ref.js";
import { sameHead, verdictHead, verdictKind, verdictProvisional, type VerdictKind } from "../verdicts.js";
import { refreshAlreadySent, verdictStatusMismatch, verdictStatusProduced, VERDICT_REFRESH } from "../verdict-status.js";
import { VERDICT_CHECK as VERDICT_STATUS_NAME } from "../verdicts.js";

/**
 * `stall-patrol --repos …`: work that has stopped moving, in the owner's own terms (#159).
 *
 * Three findings, each with the action the program expects when it is due:
 *   - a **green, verdicted PR** that nobody merged (the lead's merge or the owner's, for an outside contributor);
 *   - an **ai-ready issue untouched** for a day (a lead with free slots starts it, asks to drop the label, or says what it
 *     waits on); a bundle PR that closes it counts as covering it;
 *   - a **PR in conflict** or red for hours.
 *
 * Only the **new or grown** items are printed: a key is remembered with the day-bucket of its age, so a patrol every four
 * hours reports an item once and again only when another day has passed (or something changed its bucket). The state is a
 * JSON file in the agent's memory (`gates/stall-patrol.json`), the same place the gate scratch lives.
 */
export interface StallFinding {
  key: string;
  repo: string;
  kind: "green-held" | "green-unmerged" | "untouched-ai-ready" | "conflict" | "red" | "draft-idle" | "merged-no-verdict" | "merged-no-pr-merge" | "verdict-status";
  number: number;
  ageHours: number;
  title: string;
  /** What the program expects to happen next. */
  action: string;
}

export interface StallThresholds {
  greenHours: number;
  idleHours: number;
  conflictHours: number;
  redHours: number;
  draftHours: number;
}

export const STALL_THRESHOLDS: StallThresholds = { greenHours: 2, idleHours: 24, conflictHours: 12, redHours: 6, draftHours: 24 };

/** How far back a merge is checked for a verdict at its head: one patrol interval plus one (#183). */
export const MERGED_LOOKBACK_HOURS = 24;
const MERGED_SEARCH = `query($q:String!){search(query:$q,type:ISSUE,first:100){nodes{__typename ... on PullRequest{repository{nameWithOwner} number title mergedAt mergedBy{login} headRefOid comments(last:30){nodes{author{login} body createdAt}} reviews(last:20){nodes{author{login} state commit{oid} body submittedAt}}}}}}`;

/** The verdicts at `head` with their times: a merge is fine only when an APPROVE existed at the head before it (#183). */
function verdictsAtHead(comments: Array<{ author: string; body: string; at: number }>, reviews: Array<{ author: string; state: string; commit: string; at: number; body: string }>, head: string, trusted?: string[]): Array<{ kind: VerdictKind; by: string; at: number }> {
  const out: Array<{ kind: VerdictKind; by: string; at: number }> = [];
  const want = head.toLowerCase();
  // #189: a verdict by the owner's personal account (the token a worker could reach) is not a verdict; only the App (or an
  // explicitly trusted login) counts here too, or a forged APPROVE would hide the merge from this patrol.
  const ok = (a: string) => !trusted || trusted.includes(String(a ?? "").toLowerCase());
  for (const c of comments) { if (!ok(c.author)) continue; if (verdictProvisional(c.body)) continue; const k = verdictKind(c.body); const h = verdictHead(c.body); if (k && h && sameHead(h, want)) out.push({ kind: k, by: c.author, at: c.at }); }
  for (const r of reviews) {
    if (!ok(r.author)) continue;
    if (verdictProvisional(r.body)) continue; // #198: a provisional verdict is not the head's verdict
    if (!r.commit || !sameHead(r.commit.toLowerCase(), want)) continue;
    const k = verdictKind(r.body) ?? (r.state === "APPROVED" ? "approve" : r.state === "CHANGES_REQUESTED" ? "changes_requested" : undefined);
    if (k) out.push({ kind: k, by: r.author, at: r.at });
  }
  return out.sort((a, b) => a.at - b.at);
}

export interface StallOptions {
  now?: Date;
  thresholds?: Partial<StallThresholds>;
  /** Which lead owns a repository (for the grouping line); absent: the repository stands alone. */
  leadOf?: (repo: string) => string | undefined;
  /** key → signature of what was last reported; the caller keeps it between patrols. */
  seen?: Record<string, string>;
  /** A repository (or an owner's search) that could not be read: the patrol names it and carries on (#173). */
  onSkip?: (s: StallSkip) => void;
  /** #189: logins whose verdict comments count for a merge, per repository (default: any; the daemon passes the App's). */
  verdictAuthors?: (repo: string) => string[] | undefined;
  /** #188: whether `pr_merge` recorded this merged PR (merge-audit.jsonl in the project state dir). */
  mergeAudit?: (repo: string, pr: number) => boolean;
  /** #320: the open steps carrying each issue (`repo#N`) and whether they still hold it (see `ledger/waiting.ts`). */
  issueSteps?: () => Map<string, Array<{ id: string; state: string; held: boolean; line: string }>>;
}

/** A repository the patrol could not read (#173): skipped with a row, never a whole-patrol failure. */
export interface StallSkip { repo: string; owner: string; reason: string; /** The credential was refused (e.g. a classic PAT on an org that forbids it). */ auth: boolean }

const DAY = 24 * 3600_000;
/** #324: the space between two GitHub search queries (the search API allows 30 a minute; the patrol does 3 per owner). */
export const SEARCH_SPACING_MS = 400;

/** One search per owner (the owner's stall-scan shape): everything open in that owner's repository set at once. */
// #223: the open PRs also carry their head, comments/reviews (the verdict at the head) and the commit status contexts
// (the repository's `verdict at head` status), so the patrol can see a verdict whose status never followed.
const PR_SEARCH = `query($q:String!){search(query:$q,type:ISSUE,first:100){nodes{__typename ... on PullRequest{state repository{nameWithOwner} number title isDraft updatedAt mergeable reviewDecision author{login} labels(first:20){nodes{name}} headRefOid comments(last:30){nodes{author{login} body createdAt}} reviews(last:20){nodes{author{login} state commit{oid} body submittedAt}} commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:50){nodes{__typename ... on StatusContext{context state} ... on CheckRun{name conclusion}}}}}}} closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}}`;
const ISSUE_SEARCH = `query($q:String!){search(query:$q,type:ISSUE,first:100){nodes{__typename ... on Issue{state repository{nameWithOwner} number title updatedAt labels(first:20){nodes{name}}}}}}`;

type OpenGh = Pick<GithubApi, "listOpen"> & {
  graphqlJson?: (query: string, vars?: Record<string, string>) => Promise<{ data?: { search?: { nodes?: unknown[] } } }>;
  /** #223: the fallback for a client without GraphQL, and the one retry a verdict/status mismatch gets. */
  issueComments?: (repo: string, n: number) => Promise<Array<{ author: string; at: string; body: string }>>;
  commitStatuses?: (repo: string, ref: string) => Promise<Array<{ name: string; state: string; bucket: string }>>;
  pr?: (repo: string, n: number) => Promise<{ reviews?: Array<{ author: string; state?: string; commit?: string; at?: string; body?: string }> }>;
  /** #297: the PRs whose step carries an owner hold (`repo#N`), with the hold's text: a held PR is not "mergeable now". */
  held?: () => Map<string, string>;
  /** #248: whether the repository produces the `verdict at head` status (a workflow file is the producer's source). */
  repoFile?: (repo: string, path: string, ref: string) => Promise<string>;
  comment?: (repo: string, n: number, body: string) => Promise<void>;
};

function checksOf(state: unknown): "success" | "failure" | "pending" | "none" {
  const s = String(state ?? "");
  if (s === "SUCCESS") return "success";
  if (s === "FAILURE" || s === "ERROR") return "failure";
  if (s === "PENDING" || s === "EXPECTED") return "pending";
  return "none";
}

/**
 * The open PRs and issues per repository. With a GraphQL client the patrol runs **one search per owner** (two queries:
 * the open PRs and the ai-ready issues), the same shape the owner's own scan used; without one it falls back to
 * `listOpen` per repository (#159). The fallback is for tests and for a client that has no GraphQL.
 */
/** A credential refusal, told apart from a transient read error for the skip row's label. */
const AUTH_REFUSED = /forbids access|personal access token|bad credentials|HTTP 401|HTTP 403|Resource not accessible|forbidden/i;
/**
 * The line that says what happened: the credential/refusal line when there is one, else the HTTP status / rate-limit
 * line (the `gh` stderr body), else the command line. #324: a search failure used to print only "Command failed: gh api
 * graphql …", which hid the 403 API rate limit behind it.
 */
const firstLine = (e: unknown): string => {
  const lines = String((e as Error)?.message ?? e).split("\n").map((l) => l.trim()).filter(Boolean);
  const pick = lines.find((l) => AUTH_REFUSED.test(l))
    ?? lines.find((l) => /HTTP \d{3}|rate limit|secondary rate|abuse detection|"message"|errors/i.test(l) && !/^Command failed:/.test(l))
    ?? lines[0] ?? "";
  return pick.replace(/^gh:\s*/, "").slice(0, 240);
};
// #324: a 403 from the search API's rate limit is not a credential refusal (it says "HTTP 403" too): do not label it so,
// and let the retry path see it.
const RATE_LIMITED = /rate limit|secondary rate|abuse detection|HTTP 429/i;
const isAuth = (e: unknown): boolean => { const m = String((e as Error)?.message ?? e); return AUTH_REFUSED.test(m) && !RATE_LIMITED.test(m); };

async function loadOpen(gh: OpenGh, repos: string[], onSkip?: (s: StallSkip) => void, now: number = Date.now()): Promise<Map<string, { prs: any[]; issues: any[]; merged: any[] }>> {
  const map = new Map(repos.map((r) => [r, { prs: [] as any[], issues: [] as any[], merged: [] as any[] }]));
  const skip = (repo: string, owner: string, what: string, e: unknown) => { const reason = firstLine(e); onSkip?.({ repo, owner, reason: what ? `${what}: ${reason}` : reason, auth: isAuth(e) }); };
  // #173: one unreadable repository must not make every other repository's patrol silent. Each read is per repository (or
  // per owner's search), and a refusal is a skip row the patrol prints, not an exception that kills the run (AtelierArith
  // refuses the classic PAT, and its presence made 9 of 9 stall-patrol runs fail with no output at all).
  if (!gh.graphqlJson) {
    for (const repo of repos) {
      try {
        const { prs, issues } = await gh.listOpen(repo);
        // #236: the endpoint is asked for `state=open`, but a stale page can still carry a closed entry; filter it here too.
        map.set(repo, { prs: prs.filter((p: any) => (p.state ?? "open") === "open"), issues: issues.filter((i: any) => (i.state ?? "open") === "open"), merged: [] });
      }
      catch (e) { skip(repo, repo.split("/")[0], "", e); }
    }
    return map;
  }
  // #324: GitHub's search API allows 30 requests a minute; one owner needs three searches (PRs, ai-ready issues, merged
  // PRs), and the patrol fires them in a few seconds for every owner. Queries are spaced a little, and a rate-limit
  // failure is retried once after a pause (the body now says what failed; see firstLine).
  const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const search = async (query: string, vars: Record<string, string>): Promise<any> => {
    await pause(SEARCH_SPACING_MS);
    try {
      return await gh.graphqlJson!(query, vars);
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (!RATE_LIMITED.test(msg) || isAuth(e)) throw e;
      await pause(3_000);
      return await gh.graphqlJson!(query, vars);
    }
  };
  const owners = [...new Set(repos.map((r) => r.split("/")[0]))].sort();
  for (const owner of owners) {
    let prErr: unknown;
    let issueErr: unknown;
    let mergedErr: unknown;
    try {
      const prs = (await search(PR_SEARCH, { q: `is:pr is:open user:${owner}` })).data?.search?.nodes ?? [];
      for (const n of prs as any[]) {
        if (!n || (n.__typename && n.__typename !== "PullRequest")) continue;
        const repo = n.repository?.nameWithOwner;
        const slot = map.get(repo);
        if (!slot) continue;
        // #236: the search index can answer with a PR that has since been merged or closed (`is:open` is stale for a while).
        // A closed PR cannot be worked or merged: drop it before anything is reported.
        if (n.state !== undefined && String(n.state).toUpperCase() !== "OPEN") continue;
        const closes = (n.closingIssuesReferences?.nodes ?? []).map((c: any) => `${c.repository?.nameWithOwner ?? repo}#${c.number}`);
        const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
        const comments = (Array.isArray(n.comments?.nodes) ? n.comments.nodes : []).filter(Boolean).map((c: any) => ({ author: String(c.author?.login ?? ""), body: String(c.body ?? ""), at: String(c.createdAt ?? "") }));
        const reviews = (Array.isArray(n.reviews?.nodes) ? n.reviews.nodes : []).filter(Boolean).map((r: any) => ({ author: String(r.author?.login ?? ""), state: String(r.state ?? ""), commit: String(r.commit?.oid ?? ""), at: String(r.submittedAt ?? ""), body: String(r.body ?? "") }));
        const statuses = (Array.isArray(rollup?.contexts?.nodes) ? rollup.contexts.nodes : []).filter(Boolean).map((c: any) => (c.__typename === "StatusContext" ? { name: String(c.context ?? ""), state: String(c.state ?? "") } : { name: String(c.name ?? ""), state: String(c.conclusion ?? "") }));
        slot.prs.push({
          repo, state: "open", number: n.number, title: n.title, draft: !!n.isDraft, checks: checksOf(rollup?.state),
          headSha: String(n.headRefOid ?? n.commits?.nodes?.[0]?.commit?.oid ?? ""),
          reviewDecision: n.reviewDecision === "APPROVED" || n.reviewDecision === "CHANGES_REQUESTED" || n.reviewDecision === "REVIEW_REQUIRED" ? n.reviewDecision : "",
          labels: (n.labels?.nodes ?? []).map((l: any) => l.name).sort(), updatedAt: n.updatedAt, mergeable: n.mergeable,
          author: n.author?.login ?? "", ...(closes.length ? { closes } : {}),
          ...(comments.length ? { comments } : {}), ...(reviews.length ? { reviews } : {}), ...(statuses.length ? { statuses } : {}),
        });
      }
    } catch (e) { prErr = e; }
    try {
      const issues = (await search(ISSUE_SEARCH, { q: `is:issue is:open label:ai-ready user:${owner}` })).data?.search?.nodes ?? [];
      for (const n of issues as any[]) {
        if (!n || (n.__typename && n.__typename !== "Issue")) continue;
        const repo = n.repository?.nameWithOwner;
        const slot = map.get(repo);
        if (!slot) continue;
        // #236: a closed issue carrying `ai-ready` was reported as stalled for 244h (tenferro-benchmark #495). A closed
        // issue cannot be worked; the label stays on it (owner 2026-12-22: do not strip it), the patrol drops it.
        if (n.state !== undefined && String(n.state).toUpperCase() !== "OPEN") continue;
        slot.issues.push({ repo, state: "open", number: n.number, title: n.title, labels: (n.labels?.nodes ?? []).map((l: any) => l.name), updatedAt: n.updatedAt });
      }
    } catch (e) { issueErr = e; }
    // #183: PRs merged in the last day, to say which had no APPROVE verdict at the merged head (and who merged them).
    try {
      const since = new Date(now - MERGED_LOOKBACK_HOURS * 3600_000).toISOString().slice(0, 19) + "Z";
      const merged = (await search(MERGED_SEARCH, { q: `is:pr is:merged user:${owner} updated:>=${since}` })).data?.search?.nodes ?? [];
      for (const n of merged as any[]) {
        if (!n || (n.__typename && n.__typename !== "PullRequest")) continue;
        const slot = map.get(n.repository?.nameWithOwner);
        if (slot) slot.merged.push(n);
      }
    } catch (e) { mergedErr = e; }
    const ownerRepos = repos.filter((r) => r.split("/")[0] === owner);
    if (prErr !== undefined) for (const repo of ownerRepos) skip(repo, owner, "open PRs", prErr);
    else if (issueErr !== undefined) for (const repo of ownerRepos) skip(repo, owner, "ai-ready issues", issueErr);
    else if (mergedErr !== undefined) for (const repo of ownerRepos) skip(repo, owner, "merged PRs", mergedErr);
  }
  return map;
}

/** The items that are due now, in a stable order (lead, then kind, then number). */
export async function findStalls(gh: OpenGh, repos: string[], o: StallOptions = {}): Promise<StallFinding[]> {
  const now = (o.now ?? new Date()).getTime();
  const th = { ...STALL_THRESHOLDS, ...(o.thresholds ?? {}) };
  const out: StallFinding[] = [];
  const hours = (s: string | undefined) => (s ? (now - Date.parse(s)) / 3600_000 : 0);
  const opened = await loadOpen(gh, repos, o.onSkip, now);
  for (const repo of [...repos].sort()) {
    const { prs, issues, merged } = opened.get(repo) ?? { prs: [], issues: [], merged: [] };
    // A bundle PR covers every issue its `Closes` lines name: the ai-ready queue counts those as started (#159).
    const covered = new Set<string>();
    for (const p of prs) for (const c of p.closes ?? []) { const m = /^([^#]+)#(\d+)$/.exec(c); if (m) covered.add(`${m[1]}#${m[2]}`); }
    for (const p of prs) {
      if (p.state !== undefined && p.state !== "open") continue; // #236: never report a closed or merged PR
      const age = hours(p.updatedAt);
      const label = `labels=${p.labels.join(",") || "-"}`;
      const verdicted = p.labels.includes("xreview:done") || p.reviewDecision === "APPROVED";
      // #223: a verdict at this head whose repository status (`verdict at head`) never followed. One refresh is issued
      // here; a status that is still not green on the next patrol is reported (the owner's stall-scan reports the same
      // as VERDICT-STATUS-MISMATCH). Without the read methods the check cannot run; the graph alone does not say what
      // the verdict was.
      if (verdicted && p.headSha) {
        let comments = Array.isArray(p.comments) ? p.comments : undefined;
        let reviews = Array.isArray(p.reviews) ? p.reviews : undefined;
        let statuses = Array.isArray(p.statuses) ? p.statuses : undefined;
        if ((comments === undefined || statuses === undefined) && (gh.issueComments || gh.commitStatuses)) {
          if (comments === undefined && gh.issueComments) comments = await gh.issueComments(repo, p.number).catch(() => []);
          if (statuses === undefined && gh.commitStatuses) statuses = await gh.commitStatuses(repo, p.headSha).catch(() => []);
          if (reviews === undefined && gh.pr) reviews = (await gh.pr(repo, p.number).catch(() => undefined))?.reviews ?? [];
        }
        // #248: a repository without the xreview-labels workflow never produces the status, so a "mismatch" there is not a
        // problem to refresh or report — it posted /xreview-refresh on tensor4all-agent-rules#62, where nothing listens.
        // A status of that name at the head is proof enough that something produces it (the mismatch case this patrol is
        // about); otherwise ask whether the repository has the workflow at all.
        const namedStatus = ((statuses ?? []) as Array<{ name?: string }>).some((x) => VERDICT_STATUS_NAME.test(String(x?.name ?? "")));
        const produced = comments !== undefined && statuses !== undefined
          && (namedStatus || await verdictStatusProduced({ gh: gh as any, repo, head: String(p.headSha) }));
        if (produced && comments !== undefined && statuses !== undefined) {
          const mm = verdictStatusMismatch({ head: String(p.headSha), comments, reviews, statuses, trusted: o.verdictAuthors?.(repo) });
          if (mm) {
            const tried = refreshAlreadySent(comments, mm.at);
            const head8 = String(p.headSha).slice(0, 8);
            if (!tried && gh.comment) {
              try { await gh.comment(repo, p.number, VERDICT_REFRESH); } catch {
                out.push({ key: `verdict-status:${repo}#${p.number}`, repo, kind: "verdict-status", number: p.number, ageHours: age, title: p.title, action: `the APPROVE verdict at ${head8} (${mm.by}) has not become the required "verdict at head" status (${mm.state}), and /xreview-refresh could not be posted: comment it on the PR once, and report it to the owner (#sir) if it still fails — ${label}` });
              }
            } else {
              out.push({ key: `verdict-status:${repo}#${p.number}`, repo, kind: "verdict-status", number: p.number, ageHours: age, title: p.title, action: `the APPROVE verdict at ${head8} (${mm.by}) has not become the required "verdict at head" status (${mm.state})${tried ? " even after one /xreview-refresh" : ""}: the branch policy keeps the PR unmergeable — ${tried ? "report it to the owner (#sir)" : "comment /xreview-refresh on the PR once, and report it to the owner (#sir) if it still fails"}; do not report the PR as waiting for auto-merge only — ${label}` });
            }
          }
        }
      }
      if (!p.draft && p.checks === "success" && verdicted && age >= th.greenHours) {
        // #297: green and verdicted is not enough when the step that owns the PR carries an owner hold: report it as held.
        const hold = gh.held?.().get(`${repo}#${p.number}`);
        if (hold) {
          out.push({ key: `held:${repo}#${p.number}`, repo, kind: "green-held", number: p.number, ageHours: age, title: p.title, action: `held by the owner: "${hold.slice(0, 120)}" — do not merge, and do not withdraw the hold; the owner releases it (task_update release_hold) — ${label}` });
        } else {
        out.push({ key: `green:${repo}#${p.number}`, repo, kind: "green-unmerged", number: p.number, ageHours: age, title: p.title, action: `merge it (the lead with pr_merge; an outside contributor's PR is the owner's) — ${label}` });
        }
      }
      if (!p.draft && p.mergeable === "CONFLICTING" && age >= th.conflictHours) {
        out.push({ key: `conflict:${repo}#${p.number}`, repo, kind: "conflict", number: p.number, ageHours: age, title: p.title, action: "rebase it on the base branch (a conflicting PR cannot be merged) — " + label });
      }
      if (!p.draft && p.checks === "failure" && age >= th.redHours) {
        out.push({ key: `red:${repo}#${p.number}`, repo, kind: "red", number: p.number, ageHours: age, title: p.title, action: "fix the red checks or drop the PR — " + label });
      }
      if (p.draft && age >= th.draftHours) {
        out.push({ key: `draft:${repo}#${p.number}`, repo, kind: "draft-idle", number: p.number, ageHours: age, title: p.title, action: "ready it or say what it waits on" });
      }
    }
    // #183: a merge with no APPROVE verdict at the merged head. The merge credential is the slot's App token (its
    // "pull requests: write" cannot be split from merge), so the program cannot prevent it; it names the PR, the merged
    // head and who merged it, and the reader judges (the owner's click has merged_by the owner, not a bot).
    for (const m of merged) {
      const mergedAt = m.mergedAt ? Date.parse(m.mergedAt) : NaN;
      if (!Number.isFinite(mergedAt)) continue;
      const age = (now - mergedAt) / 3600_000;
      if (age < 0 || age > MERGED_LOOKBACK_HOURS) continue;
      const head = String(m.headRefOid ?? "");
      const comments = (Array.isArray(m.comments?.nodes) ? m.comments.nodes : []).filter(Boolean).map((c: any) => ({ author: String(c.author?.login ?? ""), body: String(c.body ?? ""), at: Date.parse(c.createdAt ?? "") || 0 }));
      const reviews = (Array.isArray(m.reviews?.nodes) ? m.reviews.nodes : []).filter(Boolean).map((r: any) => ({ author: String(r.author?.login ?? ""), state: String(r.state ?? ""), commit: String(r.commit?.oid ?? ""), at: Date.parse(r.submittedAt ?? "") || 0, body: String(r.body ?? "") }));
      const who = m.mergedBy?.login ? String(m.mergedBy.login) : "unknown";
      // #188/#189: a merge that is not in the leads' pr_merge audit (merge-audit.jsonl in the project state dir) went
      // around pr_merge: reported whatever the verdict says; an owner's click leaves no audit line either, so merged_by is
      // named next to the head here too.
      if (o.mergeAudit && !o.mergeAudit(repo, m.number)) {
        out.push({ key: `merged-audit:${repo}#${m.number}`, repo, kind: "merged-no-pr-merge", number: m.number, ageHours: age, title: String(m.title ?? ""), action: `merged at ${head.slice(0, 8)} by ${who} with no pr_merge record (the leads' merge-audit.jsonl has no merged line for it) — an owner click leaves none either; otherwise the merge went around pr_merge` });
      }
      const vs = verdictsAtHead(comments, reviews, head, o.verdictAuthors?.(repo));
      if (vs.some((v) => v.kind === "approve" && v.at <= mergedAt)) continue; // a real verdict at the head before the merge
      const late = vs.find((v) => v.kind === "approve" && v.at > mergedAt);
      const bad = vs.find((v) => v.kind !== "approve" && v.at <= mergedAt);
      const blame = bad ? `${bad.kind} by ${bad.by} at that head before the merge` : late ? `only an APPROVE by ${late.by} arrived after the merge` : "no verdict at that head";
      out.push({ key: `merged:${repo}#${m.number}`, repo, kind: "merged-no-verdict", number: m.number, ageHours: age, title: String(m.title ?? ""), action: `merged at ${head.slice(0, 8)} by ${who} with no APPROVE verdict at that head (${blame}) — if ${who} is not the owner's click the merge went around pr_merge; check the change and the gate` });
    }
    for (const t of issues) {
      if (t.state !== undefined && t.state !== "open") continue; // #236: never report a closed issue
      if (!t.labels.includes("ai-ready")) continue;
      const age = hours(t.updatedAt);
      if (age < th.idleHours) continue;
      if (covered.has(`${repo}#${t.number}`)) continue; // an open bundle names it in Closes
      // #320: a waiting (in force) / needs_owner / parked step in the lead's ledger holds the issue: not "untouched".
      // Once the wait expires or ends the step is no longer held and the issue is reported again; the action then shows
      // the step's current state and notes, not an older message's reason.
      const carried = o.issueSteps?.().get(`${repo}#${t.number}`);
      if (carried?.some((x) => x.held)) continue;
      out.push({ key: `idle:${repo}#${t.number}`, repo, kind: "untouched-ai-ready", number: t.number, ageHours: age, title: t.title, action: `start it (or bundle it), ask the owner to drop ai-ready, or record what it waits on${carried?.length ? ` — its step now: ${carried.map((x) => x.line).join("; ")}` : ""}` });
    }
  }
  return out.sort((a, b) => (o.leadOf?.(a.repo) ?? a.repo).localeCompare(o.leadOf?.(b.repo) ?? b.repo) || a.kind.localeCompare(b.kind) || a.number - b.number);
}

/** The signature an item carries in the "seen" map: its kind and the day-bucket of its age. */
export function stallSignature(f: StallFinding): string {
  return `${f.kind}:${Math.floor(f.ageHours / 24)}`;
}

/** The patrol text: only the new or grown items; `seen` is updated for the next run. Skipped repositories are named every run. */
export function stallReport(items: StallFinding[], o: { now?: Date; leadOf?: (repo: string) => string | undefined; seen?: Record<string, string>; thresholds?: Partial<StallThresholds>; skips?: StallSkip[] } = {}): { text: string; seen: Record<string, string> } {
  const seen = { ...(o.seen ?? {}) };
  const due = items.filter((f) => seen[f.key] !== stallSignature(f));
  for (const f of due) seen[f.key] = stallSignature(f);
  for (const k of Object.keys(seen)) if (!items.some((f) => f.key === k)) delete seen[k]; // finished items are forgotten
  const th = { ...STALL_THRESHOLDS, ...(o.thresholds ?? {}) };
  const skips = [...(o.skips ?? [])].sort((a, b) => (o.leadOf?.(a.repo) ?? a.repo).localeCompare(o.leadOf?.(b.repo) ?? b.repo) || a.repo.localeCompare(b.repo));
  const skipLines = skips.map((s) => { const lead = o.leadOf?.(s.repo); return `  ${lead ? `${lead} ` : ""}${s.repo} skip ${s.auth ? "auth=pat" : "read"} — ${s.reason}`; });
  const skipBlock = skips.length ? ["skipped (" + skips.length + " repo" + (skips.length === 1 ? "" : "s") + "):", ...skipLines] : [];
  if (!due.length) return { text: ["stall-patrol: nothing new", ...skipBlock].join("\n") + "\n", seen };
  const groups = new Map<string, StallFinding[]>();
  for (const f of due) { const lead = o.leadOf?.(f.repo) ?? f.repo; groups.set(lead, [...(groups.get(lead) ?? []), f]); }
  const lines: string[] = [];
  for (const [lead, fs] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`${lead}:`);
    for (const f of fs) lines.push(`  ${f.kind} ${f.repo}#${f.number} age=${Math.round(f.ageHours)}h "${f.title}" — ${f.action}`);
  }
  lines.push(...skipBlock);
  lines.push(`stall-patrol: ${due.length} new (green ≥ ${th.greenHours}h, ai-ready untouched ≥ ${th.idleHours}h, red ≥ ${th.redHours}h, draft ≥ ${th.draftHours}h)${skips.length ? `; ${skips.length} repo${skips.length === 1 ? "" : "s"} skipped` : ""}`);
  return { text: lines.join("\n") + "\n", seen };
}

/** `leadOf(repo)` from the project's `leads/*.toml`: the first lead whose `repos` names it, as the patrol is grouped. */
export function leadOfFromConfig(configDir: string): (repo: string) => string | undefined {
  const map = new Map<string, string>();
  const dir = join(configDir, "leads");
  const ids = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".toml")).map((f) => f.slice(0, -5)).sort() : [];
  for (const id of ids) {
    try {
      const t = parse(readFileSync(join(dir, `${id}.toml`), "utf8")) as { repos?: unknown };
      if (!Array.isArray(t.repos)) continue;
      for (const r of t.repos) if (typeof r === "string" && !map.has(r)) map.set(r, `lead-${id}`);
    } catch { /* a bad config is another gate's finding */ }
  }
  return (repo) => map.get(repo);
}

/** The gate entry point: runs `findStalls` and `stallReport`, keeping the seen map in the agent's memory. */
export async function stallPatrol(args: string[], gh: OpenGh, o: { now?: Date; leadOf?: (repo: string) => string | undefined; readSeen?: () => Record<string, string>; writeSeen?: (s: Record<string, string>) => void; issueSteps?: StallOptions["issueSteps"] } = {}): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("stall-patrol needs --repos owner/name[,owner/name]");
  const skips: StallSkip[] = [];
  const items = await findStalls(gh, repos, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}), ...(o.issueSteps ? { issueSteps: o.issueSteps } : {}), onSkip: (s) => skips.push(s) });
  const { text, seen } = stallReport(items, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}), seen: o.readSeen?.() ?? {}, skips });
  o.writeSeen?.(seen);
  // #324: a run that skipped repositories says so on its own line, so the gate output (and the lead's report) carries it.
  return (skips.length ? `ERROR stall-patrol-skipped repos=${skips.length}\n` : "") + text;
}
