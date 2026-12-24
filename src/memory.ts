import { execFile, execFileSync } from "node:child_process";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, appendJsonl, dateOf, ensureDir, readJsonl, stamp, systemClock } from "./util.js";

/** Directories created at init; `runs/` is written but not normally read or indexed. */
const DIRS = ["ledger/decisions", "ledger/verdicts", "proposals", "log", "gates", "runs", "threads", "tasks"];
const INDEXED = [/^MEMORY\.md$/, /^handoff\.md$/, /^instructions\.jsonl$/, /^ledger\//, /^proposals\//, /^log\//, /^gates\//, /^threads\//];

/** Runs `git` with these arguments; rejects with an error carrying `code` and `stderr` when it exits non-zero. */
export type GitRunner = (args: string[], env: Record<string, string>) => Promise<{ stdout: string; stderr: string }>;

/**
 * How git is run: a hung git (a lock, a prompt, an editor) must end as a reported failure, never block a lane or the
 * shutdown. So: a timeout, a large output buffer, no terminal prompt, no editor, and stdin closed.
 */
export const GIT_TIMEOUT_MS = 30_000;
export const GIT_MAX_BUFFER = 16 << 20;
export const GIT_ENV = { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" } as const;

export const execGit: GitRunner = (args, env) =>
  new Promise((res, rej) => {
    const child = execFile(
      "git", args,
      { env: { ...process.env, ...env, ...GIT_ENV }, timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: GIT_MAX_BUFFER },
      (err, stdout, stderr) => {
        if (err) rej(Object.assign(err, { stderr: String(stderr) }));
        else res({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    child.stdin?.end();
  });

export class Memory {
  readonly root: string;
  private db?: DatabaseSync;
  /** Where a git failure other than "nothing to commit" is reported; set by the owner of the memory (its run log). */
  onGitError: (message: string) => void = (m) => console.error(`[memory] ${m}`);
  private gitQueue: Promise<void> = Promise.resolve();
  /** Failures already reported today, by (command, first stderr line): a persistent failure is reported once a day. */
  private reported = new Set<string>();
  /** `author` signs the git commits (author and committer): the role (`superagent`, `lead-<name>`). */
  constructor(root: string, private clock: Clock = systemClock, private author = "superagent", private git: GitRunner = execGit) {
    this.root = resolve(root);
  }

  init(): void {
    ensureDir(this.root);
    for (const d of DIRS) ensureDir(join(this.root, d));
    // A new memory starts with a line, not with nothing: an empty file reads as a broken tool (#145).
    for (const f of ["MEMORY.md"] as const) {
      const p = this.path(f);
      if (!existsSync(p)) writeFileSync(p, "# MEMORY\n\nWhat this agent knows, kept short. Written by `memory_write`.\n");
    }
    const handoff = join(this.root, "handoff.md");
    if (!existsSync(handoff)) writeFileSync(handoff, "");
    // The state files are derived and stay out of git.
    const ign = join(this.root, ".gitignore");
    if (!existsSync(ign)) writeFileSync(ign, "tasks/state.sqlite*\nindex.sqlite*\n*.lock\n");
    // The repository exists from the start, so `git log` works before the first run and a crash before the first
    // commit still leaves the files in a repository. Synchronous on purpose: this is startup, not the run path.
    if (!existsSync(join(this.root, ".git"))) {
      try {
        execFileSync("git", ["-C", this.root, "init", "-q"], {
          env: { ...process.env, ...GIT_ENV }, timeout: GIT_TIMEOUT_MS, stdio: ["ignore", "ignore", "pipe"],
        });
      } catch (e) {
        this.report("git init", "startup", e);
      }
    }
  }

  /** When a memory file was last written (0 when it does not exist): a run can tell whether it left its handoff current. */
  mtime(rel: string): number {
    try { return statSync(this.path(rel)).mtimeMs; } catch { return 0; }
  }

  path(rel: string): string {
    const full = resolve(this.root, rel);
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new Error(`path escapes the memory: ${rel}`);
    return full;
  }

  /** Whether the memory has this file: the subagent id must not collide with one that already owns a log (#143). */
  exists(rel: string): boolean { return existsSync(this.path(rel)); }

  read(rel: string, maxBytes = 200_000): string {
    const p = this.path(rel);
    if (!existsSync(p)) throw new Error(`no such file: ${rel}`);
    if (statSync(p).isDirectory()) {
      return readdirSync(p).sort().join("\n");
    }
    const buf = readFileSync(p, "utf8");
    if (buf.length === 0) return `(empty file: ${rel} has no content yet — nothing was written to it)`;
    return buf.length > maxBytes ? buf.slice(0, maxBytes) + "\n[truncated]" : buf;
  }

  /** Create a file that must not exist yet: nothing in memory is edited after it is written. */
  create(rel: string, content: string): void {
    const p = this.path(rel);
    if (existsSync(p)) throw new Error(`already exists, memory files are not overwritten: ${rel}`);
    ensureDir(dirname(p));
    writeFileSync(p, content, { flag: "wx" });
    this.index(rel);
  }

  /** Append to a file that belongs to one run (its log). */
  append(rel: string, content: string): void {
    const p = this.path(rel);
    ensureDir(dirname(p));
    writeFileSync(p, content, { flag: "a" });
    this.index(rel);
  }

  appendJsonl(rel: string, value: unknown): void {
    appendJsonl(this.path(rel), value);
    this.index(rel);
  }

  /** `MEMORY.md` and `handoff.md` are rewritten, under a lock. */
  async rewrite(rel: "MEMORY.md" | "handoff.md", content: string): Promise<void> {
    const lock = this.path(rel + ".lock");
    let fd = -1;
    for (let i = 0; i < 100; i++) {
      try {
        fd = openSync(lock, "wx");
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    if (fd < 0) throw new Error(`could not lock ${rel}`);
    try {
      writeFileSync(this.path(rel), content);
    } finally {
      closeSync(fd);
      unlinkSync(lock);
    }
    this.index(rel);
  }

  runLogPath(runId: string): string {
    return `log/${dateOf(this.clock())}/${runId}.md`;
  }

  transcriptPath(runId: string): string {
    return `runs/${runId}.jsonl`;
  }

  /** What a colleague (today: the superagent) handed over, as the lead recorded it. Not an owner instruction; kept apart from `instructions()`. */
  delegations(): Array<{ event_id: string; from: string; time: string; thread?: string; body: string; status: string }> {
    const latest = new Map<string, any>();
    for (const r of readJsonl(this.path("delegations.jsonl"))) latest.set(r.event_id, { ...latest.get(r.event_id), ...r });
    return [...latest.values()];
  }

  /** `asked` is the time of the owner's original message (the first record), when it differs from `time` (#187). */
  /**
   * #249 (recurrence): instructions the lead answered in their own thread. Recorded by the program when the lead posts into
   * that thread, so a stall check does not report an answered instruction as "without a task".
   */
  answeredInstructions(): string[] {
    const out = new Set<string>();
    for (const r of readJsonl(this.path("instruction-answers.jsonl"))) if (r.event_id) out.add(String(r.event_id));
    return [...out];
  }

  markInstructionAnswered(eventId: string, by: string, at: string): void {
    this.appendJsonl("instruction-answers.jsonl", { event_id: eventId, by, at });
  }

  instructions(): Array<{ event_id: string; time: string; asked?: string; thread?: string; room?: string; body: string; status: string; note?: string; /** #216: the instruction this one replaces / that replaced it. */ supersedes?: string; superseded_by?: string }> {
    const latest = new Map<string, any>();
    const first = new Map<string, string>();
    for (const r of readJsonl(this.path("instructions.jsonl"))) {
      if (!first.has(r.event_id)) first.set(r.event_id, String(r.asked_at ?? r.time ?? ""));
      latest.set(r.event_id, { ...latest.get(r.event_id), ...r });
    }
    return [...latest.values()].map((r) => {
      const asked = first.get(r.event_id) ?? "";
      return { ...r, ...(asked && asked !== String(r.time ?? "") ? { asked } : {}) };
    });
  }

  /**
   * Commit what changed, so `git log` shows what the agent remembered. Asynchronous (other lanes keep running) and
   * serialised (two lanes never race for the index lock). "Nothing to commit" is normal; any other git failure is
   * reported once through `onGitError`. Never throws.
   */
  commit(message: string): Promise<void> {
    const next = this.gitQueue.then(() => this.commitNow(message));
    this.gitQueue = next;
    return next;
  }

  private async commitNow(message: string): Promise<void> {
    const env = {
      GIT_AUTHOR_NAME: this.author, GIT_AUTHOR_EMAIL: `${this.author}@localhost`,
      GIT_COMMITTER_NAME: this.author, GIT_COMMITTER_EMAIL: `${this.author}@localhost`,
    };
    const g = (...args: string[]) => this.git(["-C", this.root, ...args], env);
    let cmd = "git";
    try {
      if (!existsSync(join(this.root, ".git"))) { cmd = "git init"; await g("init", "-q"); }
      cmd = "git add"; await g("add", "-A");
      try {
        cmd = "git diff --cached"; await g("diff", "--cached", "--quiet");
        return; // exit 0: nothing to commit
      } catch (e) {
        if ((e as { code?: unknown }).code !== 1) throw e; // exit 1: there are changes
      }
      cmd = "git commit"; await g("commit", "-q", "-m", message);
    } catch (e) {
      this.report(cmd, message, e);
    }
  }

  /** Report a git failure through `onGitError`, once a day per (command, first stderr line). Never throws. */
  private report(cmd: string, message: string, e: unknown): void {
    const err = e as { stderr?: string; message?: string; killed?: boolean; signal?: string };
    let detail = (err.stderr ?? "").trim() || err.message || String(e);
    if (err.killed) detail = `timed out after ${GIT_TIMEOUT_MS / 1000} s (${err.signal ?? "killed"}); ${detail}`;
    const key = `${dateOf(this.clock())}|${cmd}|${detail.split("\n")[0]}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    try { this.onGitError(`memory ${this.root}: ${cmd} failed (${message}): ${detail}`); } catch { /* reporting must not throw */ }
  }

  // ---- search ------------------------------------------------------------

  private open(): DatabaseSync {
    if (!this.db) {
      this.db = new DatabaseSync(join(this.root, "index.sqlite"));
      // trigram: substring match for any script, including Japanese, with no word splitting.
      this.db.exec("create virtual table if not exists docs using fts5(path unindexed, body, tokenize='trigram')");
    }
    return this.db;
  }

  index(rel: string): void {
    if (!INDEXED.some((re) => re.test(rel))) return;
    const db = this.open();
    const p = this.path(rel);
    if (!existsSync(p)) return;
    db.prepare("delete from docs where path = ?").run(rel);
    db.prepare("insert into docs(path, body) values (?, ?)").run(rel, readFileSync(p, "utf8"));
  }

  /** Rebuild the index from the files. */
  reindex(): number {
    const db = this.open();
    db.exec("delete from docs");
    let n = 0;
    for (const rel of this.walk()) if (INDEXED.some((re) => re.test(rel))) (this.index(rel), n++);
    return n;
  }

  private walk(dir = ""): string[] {
    const here = join(this.root, dir);
    return readdirSync(here, { withFileTypes: true }).flatMap((e) => {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.name === ".git") return [];
      return e.isDirectory() ? this.walk(rel) : [rel];
    });
  }

  search(query: string, limit = 10): Array<{ path: string; snippet: string }> {
    const terms = query.split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const db = this.open();
    let rows: any[];
    if (terms.every((t) => [...t].length >= 3)) {
      const q = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" AND ");
      rows = db.prepare("select path, body from docs where docs match ? order by rank limit ?").all(q, limit);
    } else {
      // Terms under three characters (common in Japanese) cannot use trigrams: scan.
      const where = terms.map(() => "body like ? escape '\\'").join(" and ");
      rows = db.prepare(`select path, body from docs where ${where} limit ?`).all(...terms.map((t) => `%${t.replace(/[\\%_]/g, "\\$&")}%`), limit);
    }
    return rows.map((r) => {
      const at = Math.max(0, r.body.indexOf(terms[0]));
      return { path: r.path, snippet: r.body.slice(Math.max(0, at - 60), at + 140).replace(/\n/g, " ") };
    });
  }

  /** Save a gate's output as a new file; returns the path. */
  saveGateOutput(job: string, out: string, suffix = "out"): string {
    const rel = `gates/${job}/${stamp(this.clock())}.${suffix}`;
    this.create(rel, out);
    return rel;
  }

  /** The newest saved output of a gate, if any. */
  lastGateOutput(job: string): string | undefined {
    const dir = this.path(`gates/${job}`);
    if (!existsSync(dir)) return undefined;
    const f = readdirSync(dir).filter((n) => n.endsWith(".out")).sort().pop();
    return f ? readFileSync(join(dir, f), "utf8") : undefined;
  }

  relative(p: string): string {
    return relative(this.root, p);
  }
}
