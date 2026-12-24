import { appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

export const iso = (d: Date) => d.toISOString();
export const dateOf = (d: Date) => d.toISOString().slice(0, 10);
/** A file-name-safe timestamp: 2026-01-02T03-04-05Z. */
export const stamp = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z").replace(/:/g, "-");

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function appendJsonl(path: string, value: unknown): void {
  ensureDir(dirname(path));
  appendFileSync(path, JSON.stringify(value) + "\n");
}

/**
 * Read a JSONL file. A truncated last line (no newline, does not parse: the program died mid-append) is dropped:
 * the file is copied to `<path>.corrupt-<stamp>` and cut back to the last whole line, so the next append starts clean.
 * A line that does not parse anywhere else is an error: that is damage, not a torn write.
 */
/**
 * `repair: false` is for a reader that does not own the file (another agent's ledger): a truncated last line is
 * skipped, and nothing is copied, rewritten or appended. The owner repairs its own file.
 */
export function readJsonl<T = any>(path: string, opts: { repair?: boolean } = {}): T[] {
  if (!existsSync(path)) return [];
  const repair = opts.repair !== false;
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  const out: T[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try {
      out.push(JSON.parse(lines[i]) as T);
    } catch (e) {
      const last = lines.slice(i + 1).every((l) => !l.trim()) && i === lines.length - 1; // no newline after it
      if (!last) throw new Error(`${path}: line ${i + 1} is not valid JSON (${(e as Error).message}); the file is damaged, not just cut short`);
      if (!repair) break;
      const copy = `${path}.corrupt-${stamp(new Date())}`;
      copyFileSync(path, copy);
      writeFileAtomic(path, lines.slice(0, i).filter((l) => l.trim()).map((l) => l + "\n").join(""));
      console.error(`[superagent] ${path}: dropped a truncated last line (${lines[i].length} bytes); the original is kept as ${copy}`);
    }
  }
  // A complete last line that lacks its newline would glue to the next append.
  if (repair && text.length && !text.endsWith("\n") && out.length && lines[lines.length - 1].trim()) appendFileSync(path, "\n");
  return out;
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export class StateCorruptError extends Error {}

/**
 * Read a state file that must not be lost. Missing: `init` (a first start). Present but unreadable: an error that
 * names the file and its `.bak`, because starting from nothing would replay old work.
 */
export function readJsonStrict<T>(path: string, init: T): T {
  if (!existsSync(path)) return init;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (e) {
    throw new StateCorruptError(
      `${path} is corrupt (${(e as Error).message}). Refusing to start: continuing from nothing would replay old messages. ` +
      `Inspect it${existsSync(path + ".bak") ? `; the previous generation is ${path}.bak (copy it over ${path} to resume from there)` : ""}; delete it only to start fresh on purpose.`,
    );
  }
}

/** Replace a file atomically: temp file in the same directory, fsync, rename. A crash leaves the old or the new file, never half. */
export function writeFileAtomic(path: string, data: string): void {
  ensureDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
  try { // make the rename itself durable
    const dfd = openSync(dirname(path), "r");
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch { /* not supported everywhere */ }
}

/** Atomic write of a state file; the previous file is kept as `<path>.bak` (one generation). */
export function writeJson(path: string, value: unknown): void {
  if (existsSync(path)) {
    try { copyFileSync(path, path + ".bak"); } catch { /* the new file matters more */ }
  }
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n");
}

/** Split a command line on whitespace, honouring single and double quotes. */
export function shellSplit(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** A tiny line-set diff: lines only in `next` get "+ ", lines only in `prev` get "- ". */
export function lineDiff(prev: string, next: string): string {
  const a = prev.split("\n").filter(Boolean);
  const b = next.split("\n").filter(Boolean);
  const as = new Set(a);
  const bs = new Set(b);
  return [...a.filter((l) => !bs.has(l)).map((l) => `- ${l}`), ...b.filter((l) => !as.has(l)).map((l) => `+ ${l}`)].join("\n");
}

/** Reject with a plain Error when `p` has not settled in `ms`. The caller's work is not cancelled; pass a signal for that. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string, onTimeout?: () => void): Promise<T> {
  let t: NodeJS.Timeout;
  const timer = new Promise<never>((_, rej) => {
    t = setTimeout(() => { onTimeout?.(); rej(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)); }, ms);
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An async queue: push from anywhere, wait with a timeout. */
export class Inbox<T> {
  private items: T[] = [];
  /** Items that must be taken before the rest (the owner wrote them: a stream of colleague reports must not starve them). */
  private urgent: T[] = [];
  private waiter?: () => void;
  push(item: T): void {
    this.items.push(item);
    this.waiter?.();
  }
  /** Front of the queue: taken first, ahead of everything already waiting. */
  pushUrgent(item: T): void {
    this.urgent.push(item);
    this.waiter?.();
  }
  drain(): T[] {
    return [...this.urgent.splice(0), ...this.items.splice(0)];
  }
  /** The items waiting, without taking them (#260: the run's reasoning level follows what has arrived). */
  peek(): T[] {
    return [...this.urgent, ...this.items];
  }
  get size(): number {
    return this.urgent.length + this.items.length;
  }
  /** Resolves when an item is available, or after `ms`. */
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.size) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        signal?.removeEventListener("abort", done);
        this.waiter = undefined;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.waiter = done;
      signal?.addEventListener("abort", done);
    });
  }
}
