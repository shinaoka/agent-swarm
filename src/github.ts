import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface PrMeta {
  repo: string; number: number; title: string; url: string;
  state: "open" | "closed" | "merged";
  draft: boolean; headSha: string; mergeCommit?: string;
  author: string; labels: string[];
  reviewDecision: string; // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ""
  checks: "success" | "failure" | "pending" | "none";
  comments: number; updatedAt: string;
}
export interface IssueMeta {
  repo: string; number: number; title: string; url: string;
  state: "open" | "closed"; completed: boolean;
  author: string; labels: string[]; comments: number; updatedAt: string;
}
export interface RunMeta { conclusion: string; updatedAt: string; url: string }

/** What the superagent may see of GitHub: metadata, never diffs or file contents. */
export interface GithubApi {
  pr(repo: string, n: number): Promise<PrMeta>;
  issue(repo: string, n: number): Promise<IssueMeta>;
  listOpen(repo: string): Promise<{ prs: PrMeta[]; issues: IssueMeta[] }>;
  tagExists(repo: string, tag: string): Promise<boolean>;
  releasePublished(repo: string, tag: string): Promise<boolean>;
  latestRun(repo: string, ref: string, workflow: string): Promise<RunMeta | undefined>;
  comment(repo: string, n: number, body: string): Promise<void>;
  addLabel(repo: string, n: number, label: string): Promise<void>;
  /** Login of the repository's owner (a user or an organisation). */
  repoOwner(repo: string): Promise<string>;
}

/** What a subagent may read in addition. Still read-only, plus one review. */
export interface GithubReader {
  prDiff(repo: string, n: number): Promise<string>;
  ciLogs(repo: string, n: number): Promise<string>;
  repoFile(repo: string, path: string, ref: string): Promise<string>;
  postReview(repo: string, n: number, body: string, event: "approve" | "request_changes" | "comment"): Promise<void>;
}

export interface PackageRegistry {
  published(registry: string, name: string, version: string): Promise<boolean>;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
export function checkRepo(repo: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`not a repository name: ${repo}`);
  return repo;
}

async function gh(args: string[]): Promise<string> {
  const { stdout } = await run("gh", args, { maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}
const ghJson = async (args: string[]) => JSON.parse(await gh(args));

function rollup(items: any[] | undefined): PrMeta["checks"] {
  if (!items?.length) return "none";
  const bad = items.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "STARTUP_FAILURE"].includes(c.conclusion ?? c.state));
  if (bad) return "failure";
  const pending = items.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING");
  return pending ? "pending" : "success";
}

const PR_FIELDS = "number,title,url,state,isDraft,headRefOid,mergeCommit,author,labels,reviewDecision,statusCheckRollup,comments,updatedAt";
const ISSUE_FIELDS = "number,title,url,state,stateReason,author,labels,comments,updatedAt";

const toPr = (repo: string, j: any): PrMeta => ({
  repo, number: j.number, title: j.title, url: j.url,
  state: j.state === "MERGED" ? "merged" : j.state === "CLOSED" ? "closed" : "open",
  draft: !!j.isDraft, headSha: j.headRefOid ?? "", mergeCommit: j.mergeCommit?.oid,
  author: j.author?.login ?? "", labels: (j.labels ?? []).map((l: any) => l.name).sort(),
  reviewDecision: j.reviewDecision ?? "", checks: rollup(j.statusCheckRollup),
  comments: j.comments?.length ?? j.comments ?? 0, updatedAt: j.updatedAt,
});
const toIssue = (repo: string, j: any): IssueMeta => ({
  repo, number: j.number, title: j.title, url: j.url,
  state: j.state === "CLOSED" ? "closed" : "open", completed: j.stateReason === "COMPLETED",
  author: j.author?.login ?? "", labels: (j.labels ?? []).map((l: any) => l.name).sort(),
  comments: j.comments?.length ?? j.comments ?? 0, updatedAt: j.updatedAt,
});

/** The `gh` command-line client. Only fixed argument templates; no free-form `gh api`. */
export class GhCli implements GithubApi, GithubReader {
  async pr(repo: string, n: number) { return toPr(repo, await ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", PR_FIELDS])); }
  async issue(repo: string, n: number) { return toIssue(repo, await ghJson(["issue", "view", String(n), "-R", checkRepo(repo), "--json", ISSUE_FIELDS])); }
  async listOpen(repo: string) {
    const [prs, issues] = await Promise.all([
      ghJson(["pr", "list", "-R", checkRepo(repo), "--state", "open", "--limit", "100", "--json", PR_FIELDS]),
      ghJson(["issue", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", ISSUE_FIELDS]),
    ]);
    return { prs: prs.map((j: any) => toPr(repo, j)), issues: issues.map((j: any) => toIssue(repo, j)) };
  }
  async tagExists(repo: string, tag: string) {
    try { await gh(["api", `repos/${checkRepo(repo)}/git/ref/tags/${encodeURIComponent(tag)}`, "--silent"]); return true; } catch { return false; }
  }
  async releasePublished(repo: string, tag: string) {
    try {
      const r = await ghJson(["release", "view", tag, "-R", checkRepo(repo), "--json", "isDraft"]);
      return !r.isDraft;
    } catch { return false; }
  }
  async latestRun(repo: string, ref: string, workflow: string) {
    const r = await ghJson(["run", "list", "-R", checkRepo(repo), "--branch", ref, "--workflow", workflow, "--limit", "1", "--json", "conclusion,updatedAt,url"]);
    return r[0] as RunMeta | undefined;
  }
  async comment(repo: string, n: number, body: string) { await gh(["issue", "comment", String(n), "-R", checkRepo(repo), "--body", body]); }
  async repoOwner(repo: string) { return (await gh(["api", `repos/${checkRepo(repo)}`, "--jq", ".owner.login"])).trim(); }
  async addLabel(repo: string, n: number, label: string) { await gh(["issue", "edit", String(n), "-R", checkRepo(repo), "--add-label", label]); }

  async prDiff(repo: string, n: number) { return gh(["pr", "diff", String(n), "-R", checkRepo(repo)]); }
  async ciLogs(repo: string, n: number) {
    const pr = await ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", "headRefName"]);
    const runs = await ghJson(["run", "list", "-R", repo, "--branch", pr.headRefName, "--limit", "1", "--json", "databaseId"]);
    if (!runs[0]) return "no CI runs";
    return gh(["run", "view", String(runs[0].databaseId), "-R", repo, "--log-failed"]);
  }
  async repoFile(repo: string, path: string, ref: string) {
    return gh(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${checkRepo(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`]);
  }
  async postReview(repo: string, n: number, body: string, event: "approve" | "request_changes" | "comment") {
    await gh(["pr", "review", String(n), "-R", checkRepo(repo), `--${event.replace("_", "-")}`, "--body", body]);
  }
}

/** crates.io, npm and PyPI, by their public JSON endpoints. */
export class HttpRegistry implements PackageRegistry {
  async published(registry: string, name: string, version: string): Promise<boolean> {
    const urls: Record<string, string> = {
      crates: `https://crates.io/api/v1/crates/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      npm: `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
      pypi: `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`,
    };
    const url = urls[registry];
    if (!url) throw new Error(`unsupported registry: ${registry}`);
    const r = await fetch(url, { headers: { "user-agent": "agent-swarm" } });
    return r.ok;
  }
}
