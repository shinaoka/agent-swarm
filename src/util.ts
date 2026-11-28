import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

export function readJsonl<T = any>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as T);
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, value: unknown): void {
  ensureDir(dirname(path));
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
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

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An async queue: push from anywhere, wait with a timeout. */
export class Inbox<T> {
  private items: T[] = [];
  private waiter?: () => void;
  push(item: T): void {
    this.items.push(item);
    this.waiter?.();
  }
  drain(): T[] {
    return this.items.splice(0);
  }
  get size(): number {
    return this.items.length;
  }
  /** Resolves when an item is available, or after `ms`. */
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.items.length) return;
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
