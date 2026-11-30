import { execFileSync } from "node:child_process";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Clock, appendJsonl, dateOf, ensureDir, readJsonl, stamp, systemClock } from "./util.js";

/** Directories created at init; `runs/` is written but not normally read or indexed. */
const DIRS = ["ledger/decisions", "ledger/verdicts", "proposals", "log", "gates", "runs", "threads", "tasks"];
const INDEXED = [/^MEMORY\.md$/, /^handoff\.md$/, /^instructions\.jsonl$/, /^ledger\//, /^proposals\//, /^log\//, /^gates\//, /^threads\//];

export class Memory {
  readonly root: string;
  private db?: DatabaseSync;
  /** `author` signs the git commits: the role (`superagent`, `lead-<name>`). */
  constructor(root: string, private clock: Clock = systemClock, private author = "superagent") {
    this.root = resolve(root);
  }

  /** `ledger: false` gives the layout without the task ledger (no role uses it now; kept for tests). */
  init(o: { ledger?: boolean } = {}): void {
    ensureDir(this.root);
    for (const d of o.ledger === false ? DIRS.filter((x) => x !== "tasks") : DIRS) ensureDir(join(this.root, d));
    for (const f of ["MEMORY.md", "handoff.md"]) {
      if (!existsSync(join(this.root, f))) writeFileSync(join(this.root, f), "");
    }
    // The state files are derived and stay out of git.
    const ign = join(this.root, ".gitignore");
    if (!existsSync(ign)) writeFileSync(ign, "tasks/state.sqlite*\nindex.sqlite*\n*.lock\n");
    if (!existsSync(join(this.root, ".git"))) {
      try {
        execFileSync("git", ["-C", this.root, "init", "-q"], { stdio: "ignore" });
      } catch {
        /* no git: the memory still works, the owner just loses `git log` */
      }
    }
  }

  path(rel: string): string {
    const full = resolve(this.root, rel);
    if (full !== this.root && !full.startsWith(this.root + sep)) throw new Error(`path escapes the memory: ${rel}`);
    return full;
  }

  read(rel: string, maxBytes = 200_000): string {
    const p = this.path(rel);
    if (!existsSync(p)) throw new Error(`no such file: ${rel}`);
    if (statSync(p).isDirectory()) {
      return readdirSync(p).sort().join("\n");
    }
    const buf = readFileSync(p, "utf8");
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

  instructions(): Array<{ event_id: string; time: string; thread?: string; body: string; status: string; note?: string }> {
    const latest = new Map<string, any>();
    for (const r of readJsonl(this.path("instructions.jsonl"))) latest.set(r.event_id, { ...latest.get(r.event_id), ...r });
    return [...latest.values()];
  }

  /** Commit what changed, so `git log` shows what the agent remembered. Best effort. */
  commit(message: string): void {
    try {
      execFileSync("git", ["-C", this.root, "add", "-A"], { stdio: "ignore" });
      execFileSync("git", ["-C", this.root, "-c", `user.name=${this.author}`, "-c", `user.email=${this.author}@localhost`, "commit", "-q", "-m", message], { stdio: "ignore" });
    } catch {
      /* nothing to commit, or no git */
    }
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
