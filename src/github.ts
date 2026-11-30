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
  /** Reviews, comments and inline review threads of a PR, as text. */
  prDiscussion(repo: string, n: number): Promise<string>;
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

/** Run `gh`; killed after `timeoutMs`, so a hung call fails instead of holding a thread's lane. */
async function ghRun(args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await run("gh", args, { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
    return stdout;
  } catch (e: any) {
    if (e.killed) throw new Error(`gh ${args.slice(0, 2).join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw e;
  }
}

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
  constructor(private timeoutMs = 60_000) {}
  private gh = (args: string[]) => ghRun(args, this.timeoutMs);
  private ghJson = async (args: string[]) => JSON.parse(await this.gh(args));
  async pr(repo: string, n: number) { return toPr(repo, await this.ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", PR_FIELDS])); }
  async issue(repo: string, n: number) { return toIssue(repo, await this.ghJson(["issue", "view", String(n), "-R", checkRepo(repo), "--json", ISSUE_FIELDS])); }
  async listOpen(repo: string) {
    const [prs, issues] = await Promise.all([
      this.ghJson(["pr", "list", "-R", checkRepo(repo), "--state", "open", "--limit", "100", "--json", PR_FIELDS]),
      this.ghJson(["issue", "list", "-R", repo, "--state", "open", "--limit", "100", "--json", ISSUE_FIELDS]),
    ]);
    return { prs: prs.map((j: any) => toPr(repo, j)), issues: issues.map((j: any) => toIssue(repo, j)) };
  }
  async tagExists(repo: string, tag: string) {
    try { await this.gh(["api", `repos/${checkRepo(repo)}/git/ref/tags/${encodeURIComponent(tag)}`, "--silent"]); return true; } catch { return false; }
  }
  async releasePublished(repo: string, tag: string) {
    try {
      const r = await this.ghJson(["release", "view", tag, "-R", checkRepo(repo), "--json", "isDraft"]);
      return !r.isDraft;
    } catch { return false; }
  }
  async latestRun(repo: string, ref: string, workflow: string) {
    const r = await this.ghJson(["run", "list", "-R", checkRepo(repo), "--branch", ref, "--workflow", workflow, "--limit", "1", "--json", "conclusion,updatedAt,url"]);
    return r[0] as RunMeta | undefined;
  }
  async comment(repo: string, n: number, body: string) { await this.gh(["issue", "comment", String(n), "-R", checkRepo(repo), "--body", body]); }
  async repoOwner(repo: string) { return (await this.gh(["api", `repos/${checkRepo(repo)}`, "--jq", ".owner.login"])).trim(); }
  async addLabel(repo: string, n: number, label: string) { await this.gh(["issue", "edit", String(n), "-R", checkRepo(repo), "--add-label", label]); }

  async prDiff(repo: string, n: number) { return this.gh(["pr", "diff", String(n), "-R", checkRepo(repo)]); }
  async prDiscussion(repo: string, n: number) {
    const v = await this.ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", "reviews,comments"]);
    const inline = await this.ghJson(["api", `repos/${repo}/pulls/${n}/comments`, "--paginate"]);
    const line = (who: any, body: string, where = "") => `- ${who?.login ?? "?"}${where}: ${String(body ?? "").replace(/\n/g, "\n  ")}`;
    return [
      "## Reviews", ...v.reviews.map((r: any) => line(r.author, `[${r.state}] ${r.body}`)),
      "## Comments", ...v.comments.map((c: any) => line(c.author, c.body)),
      "## Inline review comments", ...inline.map((c: any) => line(c.user, c.body, ` ${c.path}:${c.line ?? c.original_line ?? "?"}${c.in_reply_to_id ? ` (reply to ${c.in_reply_to_id})` : ` (thread ${c.id})`}`)),
    ].join("\n");
  }
  async ciLogs(repo: string, n: number) {
    const pr = await this.ghJson(["pr", "view", String(n), "-R", checkRepo(repo), "--json", "headRefName"]);
    const runs = await this.ghJson(["run", "list", "-R", repo, "--branch", pr.headRefName, "--limit", "1", "--json", "databaseId"]);
    if (!runs[0]) return "no CI runs";
    return this.gh(["run", "view", String(runs[0].databaseId), "-R", repo, "--log-failed"]);
  }
  async repoFile(repo: string, path: string, ref: string) {
    return this.gh(["api", "-H", "Accept: application/vnd.github.raw+json", `repos/${checkRepo(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`]);
  }
  async postReview(repo: string, n: number, body: string, event: "approve" | "request_changes" | "comment") {
    await this.gh(["pr", "review", String(n), "-R", checkRepo(repo), `--${event.replace("_", "-")}`, "--body", body]);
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
