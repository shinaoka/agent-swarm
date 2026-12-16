import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { GithubApi } from "../github.js";
import { reposArg } from "./ref.js";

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
  kind: "green-unmerged" | "untouched-ai-ready" | "conflict" | "red" | "draft-idle";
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

export interface StallOptions {
  now?: Date;
  thresholds?: Partial<StallThresholds>;
  /** Which lead owns a repository (for the grouping line); absent: the repository stands alone. */
  leadOf?: (repo: string) => string | undefined;
  /** key → signature of what was last reported; the caller keeps it between patrols. */
  seen?: Record<string, string>;
  /** A repository (or an owner's search) that could not be read: the patrol names it and carries on (#173). */
  onSkip?: (s: StallSkip) => void;
}

/** A repository the patrol could not read (#173): skipped with a row, never a whole-patrol failure. */
export interface StallSkip { repo: string; owner: string; reason: string; /** The credential was refused (e.g. a classic PAT on an org that forbids it). */ auth: boolean }

const DAY = 24 * 3600_000;

/** One search per owner (the owner's stall-scan shape): everything open in that owner's repository set at once. */
const PR_SEARCH = `query($q:String!){search(query:$q,type:ISSUE,first:100){nodes{__typename ... on PullRequest{repository{nameWithOwner} number title isDraft updatedAt mergeable reviewDecision author{login} labels(first:20){nodes{name}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} closingIssuesReferences(first:20){nodes{number repository{nameWithOwner}}}}}}}`;
const ISSUE_SEARCH = `query($q:String!){search(query:$q,type:ISSUE,first:100){nodes{__typename ... on Issue{repository{nameWithOwner} number title updatedAt labels(first:20){nodes{name}}}}}}`;

type OpenGh = Pick<GithubApi, "listOpen"> & { graphqlJson?: (query: string, vars?: Record<string, string>) => Promise<{ data?: { search?: { nodes?: unknown[] } } }> };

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
/** The line that says what happened: the credential/refusal line when there is one, else the first line. */
const firstLine = (e: unknown): string => {
  const lines = String((e as Error)?.message ?? e).split("\n").map((l) => l.trim()).filter(Boolean);
  return ((lines.find((l) => AUTH_REFUSED.test(l)) ?? lines[0] ?? "").replace(/^gh:\s*/, "").slice(0, 240));
};
const isAuth = (e: unknown): boolean => AUTH_REFUSED.test(String((e as Error)?.message ?? e));

async function loadOpen(gh: OpenGh, repos: string[], onSkip?: (s: StallSkip) => void): Promise<Map<string, { prs: any[]; issues: any[] }>> {
  const map = new Map(repos.map((r) => [r, { prs: [] as any[], issues: [] as any[] }]));
  const skip = (repo: string, owner: string, what: string, e: unknown) => { const reason = firstLine(e); onSkip?.({ repo, owner, reason: what ? `${what}: ${reason}` : reason, auth: isAuth(e) }); };
  // #173: one unreadable repository must not make every other repository's patrol silent. Each read is per repository (or
  // per owner's search), and a refusal is a skip row the patrol prints, not an exception that kills the run (AtelierArith
  // refuses the classic PAT, and its presence made 9 of 9 stall-patrol runs fail with no output at all).
  if (!gh.graphqlJson) {
    for (const repo of repos) {
      try { const { prs, issues } = await gh.listOpen(repo); map.set(repo, { prs, issues }); }
      catch (e) { skip(repo, repo.split("/")[0], "", e); }
    }
    return map;
  }
  const owners = [...new Set(repos.map((r) => r.split("/")[0]))].sort();
  for (const owner of owners) {
    let prErr: unknown;
    let issueErr: unknown;
    try {
      const prs = (await gh.graphqlJson(PR_SEARCH, { q: `is:pr is:open user:${owner}` })).data?.search?.nodes ?? [];
      for (const n of prs as any[]) {
        if (!n || (n.__typename && n.__typename !== "PullRequest")) continue;
        const repo = n.repository?.nameWithOwner;
        const slot = map.get(repo);
        if (!slot) continue;
        const closes = (n.closingIssuesReferences?.nodes ?? []).map((c: any) => `${c.repository?.nameWithOwner ?? repo}#${c.number}`);
        slot.prs.push({
          repo, number: n.number, title: n.title, draft: !!n.isDraft, checks: checksOf(n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state),
          reviewDecision: n.reviewDecision === "APPROVED" || n.reviewDecision === "CHANGES_REQUESTED" || n.reviewDecision === "REVIEW_REQUIRED" ? n.reviewDecision : "",
          labels: (n.labels?.nodes ?? []).map((l: any) => l.name).sort(), updatedAt: n.updatedAt, mergeable: n.mergeable,
          author: n.author?.login ?? "", ...(closes.length ? { closes } : {}),
        });
      }
    } catch (e) { prErr = e; }
    try {
      const issues = (await gh.graphqlJson(ISSUE_SEARCH, { q: `is:issue is:open label:ai-ready user:${owner}` })).data?.search?.nodes ?? [];
      for (const n of issues as any[]) {
        if (!n || (n.__typename && n.__typename !== "Issue")) continue;
        const repo = n.repository?.nameWithOwner;
        const slot = map.get(repo);
        if (!slot) continue;
        slot.issues.push({ repo, number: n.number, title: n.title, labels: (n.labels?.nodes ?? []).map((l: any) => l.name), updatedAt: n.updatedAt });
      }
    } catch (e) { issueErr = e; }
    const ownerRepos = repos.filter((r) => r.split("/")[0] === owner);
    if (prErr !== undefined) for (const repo of ownerRepos) skip(repo, owner, "open PRs", prErr);
    else if (issueErr !== undefined) for (const repo of ownerRepos) skip(repo, owner, "ai-ready issues", issueErr);
  }
  return map;
}

/** The items that are due now, in a stable order (lead, then kind, then number). */
export async function findStalls(gh: OpenGh, repos: string[], o: StallOptions = {}): Promise<StallFinding[]> {
  const now = (o.now ?? new Date()).getTime();
  const th = { ...STALL_THRESHOLDS, ...(o.thresholds ?? {}) };
  const out: StallFinding[] = [];
  const hours = (s: string | undefined) => (s ? (now - Date.parse(s)) / 3600_000 : 0);
  const opened = await loadOpen(gh, repos, o.onSkip);
  for (const repo of [...repos].sort()) {
    const { prs, issues } = opened.get(repo) ?? { prs: [], issues: [] };
    // A bundle PR covers every issue its `Closes` lines name: the ai-ready queue counts those as started (#159).
    const covered = new Set<string>();
    for (const p of prs) for (const c of p.closes ?? []) { const m = /^([^#]+)#(\d+)$/.exec(c); if (m) covered.add(`${m[1]}#${m[2]}`); }
    for (const p of prs) {
      const age = hours(p.updatedAt);
      const label = `labels=${p.labels.join(",") || "-"}`;
      const verdicted = p.labels.includes("xreview:done") || p.reviewDecision === "APPROVED";
      if (!p.draft && p.checks === "success" && verdicted && age >= th.greenHours) {
        out.push({ key: `green:${repo}#${p.number}`, repo, kind: "green-unmerged", number: p.number, ageHours: age, title: p.title, action: `merge it (the lead with pr_merge; an outside contributor's PR is the owner's) — ${label}` });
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
    for (const t of issues) {
      if (!t.labels.includes("ai-ready")) continue;
      const age = hours(t.updatedAt);
      if (age < th.idleHours) continue;
      if (covered.has(`${repo}#${t.number}`)) continue; // an open bundle names it in Closes
      out.push({ key: `idle:${repo}#${t.number}`, repo, kind: "untouched-ai-ready", number: t.number, ageHours: age, title: t.title, action: "start it (or bundle it), ask the owner to drop ai-ready, or record what it waits on" });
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
export async function stallPatrol(args: string[], gh: OpenGh, o: { now?: Date; leadOf?: (repo: string) => string | undefined; readSeen?: () => Record<string, string>; writeSeen?: (s: Record<string, string>) => void } = {}): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("stall-patrol needs --repos owner/name[,owner/name]");
  const skips: StallSkip[] = [];
  const items = await findStalls(gh, repos, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}), onSkip: (s) => skips.push(s) });
  const { text, seen } = stallReport(items, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}), seen: o.readSeen?.() ?? {}, skips });
  o.writeSeen?.(seen);
  return text;
}
