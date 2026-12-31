import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@mariozechner/pi-ai";
import { GithubApi, GithubMerger, GithubReader, GithubWriter, IssueMeta, PrMeta } from "../src/github.js";
import { MatrixMessage, MatrixPort, Mention, SendRequest } from "../src/matrix/types.js";

export const tmp = (): string => mkdtempSync(join(tmpdir(), "swarm-"));

export function makeConfigDir(extra: Record<string, string> = {}): string {
  const dir = tmp();
  for (const d of ["rules", "schedules", "subagents"]) mkdirSync(join(dir, d));
  writeFileSync(join(dir, "project.toml"), `name = "demo"
purpose = "A demo."
repositories = ["org/repo"]
issue_repos = ["org/framework"]
idle_minutes = 0.0005
[models]
superagent = "faux/m"
[github]
owner = "shinaoka"
[matrix]
account_id = "ACC"
owner = "@owner:x"
owner_room = "!owner:x"
work_room = "!work:x"
[budget]
tool_calls_per_message = 6
# The minimum interval between an agent's runs has its own test (test/run-gate.test.ts): these tests are about what a message
# does, so they run without the gate.
min_interval_seconds = 0
`);
  writeFileSync(join(dir, "rules", "r.md"), "R1. Be brief.\n");
  writeFileSync(join(dir, "subagents", "reviewer.toml"), `role = "Review a PR."
model = "faux/m"
tools = ["pr_read"]
budget = { tool_calls = 5 }
result = "review"
`);
  for (const [f, c] of Object.entries(extra)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), c); }
  return dir;
}

export const pr = (o: Partial<PrMeta> = {}): PrMeta => ({
  repo: "org/repo", number: 1, title: "T", url: "u", state: "open", draft: false, headSha: "aaa111", author: "a",
  labels: [], reviewDecision: "", checks: "success", comments: 0, updatedAt: "2026-01-01T00:00:00Z", ...o,
});
export const issue = (o: Partial<IssueMeta> = {}): IssueMeta => ({
  repo: "org/repo", number: 2, title: "I", url: "u", state: "open", completed: false, author: "b", labels: [], comments: 0, updatedAt: "2026-01-01T00:00:00Z", ...o,
});

export class FakeGh implements GithubApi, GithubReader, GithubWriter, GithubMerger {
  prs = new Map<number, PrMeta>();
  issues = new Map<number, IssueMeta>();
  tags = new Set<string>();
  owner = "org";
  ownerCalls = 0;
  posted: string[] = [];
  /** Nobody is an outsider unless a test says so. */
  outside = new Set<string>();
  async isOutsideContributor(_r: string, login: string) { return this.outside.has(login); }
  /** A PR's timeline: events set by a test (`events.set(n, [...])`). */
  events = new Map<number, Array<{ event: string; actor: string; at: string; label?: string }>>();
  async prEvents(_r: string, n: number) { return this.events.get(n) ?? []; }
  /** An issue's or PR's comments, by number. */
  comments = new Map<number, Array<{ author: string; at: string; body: string }>>();
  async issueComments(_r: string, n: number) { return this.comments.get(n) ?? []; }
  /** #226: commit statuses per ref (the `verdict at head` context is a status), and rulesets when a test sets them. */
  statusesByRef = new Map<string, Array<{ name: string; state: string; bucket: string; link: string }>>();
  async commitStatuses(_r: string, ref: string) { return this.statusesByRef.get(ref) ?? []; }
  rulesetsAnswer: { repo: string; error?: string; rulesets: Array<{ id: number; name: string; target: string; enforcement: string; branches?: string[]; rules: Array<{ type: string; required?: string[]; approvals?: number }> }> } | undefined;
  async rulesets(r: string) { return this.rulesetsAnswer ?? { repo: r, rulesets: [] }; }
  /** Head commit dates, by sha. */
  dates = new Map<string, string>();
  async commitDate(_r: string, sha: string) { return this.dates.get(sha) ?? ""; }
  async pr(_r: string, n: number) { const p = this.prs.get(n); if (!p) throw new Error("no pr"); return p; }
  async issue(_r: string, n: number) { const i = this.issues.get(n); if (!i) throw new Error("no issue"); return i; }
  async listOpen() { return { prs: [...this.prs.values()].filter((p) => p.state === "open"), issues: [...this.issues.values()].filter((i) => i.state === "open") }; }
  async repoOwner() { this.ownerCalls++; return this.owner; }
  async tagExists(_r: string, t: string) { return this.tags.has(t); }
  /** The commit a tag points at; tests set `tagCommits` when the target matters (#162). */
  tagCommits = new Map<string, string>();
  async tagCommit(_r: string, t: string) { return this.tagCommits?.get(t); }
  /** #172: commits (sha and parents) and ref comparisons, by ref and by `base...head`. */
  commits = new Map<string, { sha: string; parents: string[] }>();
  async commitParents(_r: string, ref: string) { const c = this.commits.get(ref); if (!c) throw new Error(`no commit ${ref}`); return c; }
  compares = new Map<string, { status: string; mergeBase?: string; files: Array<{ filename: string; status: string; additions: number; deletions: number; changes: number; sha?: string }> }>();
  async compare(_r: string, base: string, head: string) { const c = this.compares.get(`${base}...${head}`); if (!c) throw new Error(`no compare ${base}...${head}`); return c; }
  async releasePublished() { return false; }
  async latestRun() { return undefined; }
  red: Array<{ workflow: string; url: string }> = [];
  async redDefaultBranch() { return this.red; }
  async comment(_r: string, n: number, b: string) { this.posted.push(`comment ${n}: ${b}`); }
  ready = new Set<number>();
  async markReady(_r: string, n: number) { this.ready.add(n); }
  async addLabel(_r: string, n: number, l: string) { this.posted.push(`label ${n}: ${l}`); }
  async prDiff() { return "diff --git a/x b/x"; }
  async prDiscussion() { return "## Reviews\n- r: [CHANGES_REQUESTED] fix it"; }
  async ciLogs() { return "log"; }
  async repoFile() { return "file"; }
  async createIssue(r: string, a: { title: string }) { this.posted.push(`create-issue ${r}: ${a.title}`); return `https://example.test/${r}/issues/1`; }
  async createPr(r: string, a: { title: string; head: string }) { this.posted.push(`create-pr ${r}: ${a.title} from ${a.head}`); return `https://example.test/${r}/pull/1`; }
  async edit(r: string, k: string, n: number, a: { title?: string }) { this.posted.push(`edit-${k} ${r}#${n}: ${a.title ?? "(body)"}`); }
  async close(r: string, k: string, n: number, a: { reason?: string }) { this.posted.push(`close-${k} ${r}#${n}: ${a.reason ?? ""}`); }
  async reopen(r: string, k: string, n: number) { this.posted.push(`reopen-${k} ${r}#${n}`); }
  async removeLabel(r: string, n: number, l: string) { this.posted.push(`unlabel ${r}#${n}: ${l}`); }
  async assign(r: string, n: number, login: string) { this.posted.push(`assign ${r}#${n}: ${login}`); }
  async createTag(r: string, t: string, sha: string) { this.posted.push(`tag ${r} ${t} ${sha}`); }
  async createRelease(r: string, t: string) { this.posted.push(`release ${r} ${t}`); return `https://example.test/${r}/releases/${t}`; }
  method: "merge" | "squash" | "rebase" = "squash";
  merges: Array<{ repo: string; n: number; method: string }> = [];
  mergeRefusal?: string;
  async defaultMergeMethod() { return this.method; }
  defaultBranchName = "main";
  async defaultBranch() { return this.defaultBranchName; }
  async mergePr(repo: string, n: number, method: "merge" | "squash" | "rebase") { if (this.mergeRefusal) throw new Error(this.mergeRefusal); this.merges.push({ repo, n, method }); }
  async postReview(_r: string, n: number, b: string, e: string) { this.posted.push(`review ${n} ${e}: ${b}`); }
}

export class FakeMatrix implements MatrixPort {
  sent: SendRequest[] = [];
  messages = new Map<string, MatrixMessage>();
  private n = 0;
  async waitForMentions(): Promise<{ mentions: Mention[]; cursor: string }> { return { mentions: [], cursor: "c" }; }
  async getMessage(_r: string, id: string) { const m = this.messages.get(id); if (!m) throw new Error("no message " + id); return m; }
  async readThread() { return []; }
  async send(r: SendRequest) { this.sent.push(r); return { eventId: `$sent${++this.n}` }; }
  /** Make a message the feed can announce. */
  incoming(id: string, body: string, o: { sender?: string; thread?: string | null; room?: string; ts?: number; dm?: boolean } = {}): Mention {
    const room = o.room ?? "!owner:x";
    this.messages.set(id, { eventId: id, roomId: room, senderId: o.sender ?? "@owner:x", timestampMs: o.ts ?? 1, body, threadRoot: o.thread ?? null });
    return { cursor: `cur-${id}`, roomId: room, eventId: id, senderId: o.sender ?? "@owner:x", timestampMs: o.ts ?? 1, threadRoot: o.thread ?? null, kind: o.dm ? "dm" : "mention" };
  }
}

export function faux() {
  const reg = registerFauxProvider({ api: "faux-api", provider: "faux", models: [{ id: "m", contextWindow: 100_000 }], tokensPerSecond: 1_000_000 });
  return { reg, call: (name: string, args: any) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }), say: (t: string) => fauxAssistantMessage([fauxText(t)]) };
}

/** Route faux responses by who is asking: the superagent or a subagent. */
export function router(f: ReturnType<typeof faux>, queues: { parent: any[]; sub?: any[] }) {
  const step = (ctx: any) => {
    const q = String(ctx.systemPrompt).startsWith("You are a subagent") ? queues.sub! : queues.parent;
    const next = q.shift();
    if (!next) throw new Error("faux: out of responses for " + String(ctx.systemPrompt).slice(0, 20));
    return typeof next === "function" ? next(ctx) : next;
  };
  f.reg.setResponses(Array.from({ length: 50 }, () => step));
}

/** A dispatch.toml with one local and one remote machine and the design's caller. */
export const DISPATCH_BASE = `
[koushi]
owner_dir = "/koushi/owner"
[machine.here]
local = true
[machine.evo]
ssh = "agentd@evo"
key = "~/.ssh/k"
[kind.claude]
machine = "evo"
template = "worker"
slots = ["@w1:x", "@w2:x", "@w3:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[kind.advisor]
machine = "here"
template = "advisor"
slots = ["@adv:x"]
senders = ["@sa:x"]
rooms = ["!r:x"]
[caller.superagent]
may_start = ["claude", "advisor"]
max_concurrent = { claude = 2 }
needs_owner = ["advisor"]
`;
