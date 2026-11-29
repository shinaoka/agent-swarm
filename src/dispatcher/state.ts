import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { readJsonStrict, writeJson } from "../util.js";
import { WorkerRecord } from "./rules.js";

/** The workers the dispatcher has started and not yet cleared, in `workers.json`. It is the dispatcher's own book, not the agents'. */
export class WorkerBook {
  private file: string;
  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true });
    this.file = join(stateDir, "workers.json");
  }
  list(): WorkerRecord[] {
    return readJsonStrict<WorkerRecord[]>(this.file, []);
  }
  get(name: string): WorkerRecord | undefined {
    return this.list().find((w) => w.name === name);
  }
  add(w: WorkerRecord): void {
    writeJson(this.file, [...this.list(), w]);
  }
  update(name: string, patch: Partial<WorkerRecord>): void {
    writeJson(this.file, this.list().map((w) => (w.name === name ? { ...w, ...patch } : w)));
  }
  remove(name: string): void {
    writeJson(this.file, this.list().filter((w) => w.name !== name));
  }
}

const TTL_MS = 24 * 3600_000;

/**
 * The owner's approval for a kind that needs it (`needs_owner`): a token the owner creates with
 * `superagent --dispatcher --approve <kind>:<name>`, passes to the superagent in a Matrix message, and the
 * superagent gives to `worker_spawn`. It is for one kind and one name, expires after a day and is used once.
 * Only a hash is stored. It is a bearer token: the program that can write the approvals directory can make one, which
 * is the owner's user, as with every secret here.
 */
export class Approvals {
  private dir: string;
  constructor(stateDir: string, private now: () => number = Date.now) {
    this.dir = join(stateDir, "approvals");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  private file(token: string) {
    return join(this.dir, createHash("sha256").update(token).digest("hex") + ".json");
  }
  issue(kind: string, name: string): string {
    const token = randomBytes(24).toString("base64url");
    writeFileSync(this.file(token), JSON.stringify({ kind, name, expires: this.now() + TTL_MS }), { mode: 0o600 });
    return token;
  }
  /** Valid for exactly this kind and name, not expired. Does not use it up. */
  valid(token: unknown, kind: string, name: string): boolean {
    if (typeof token !== "string" || !token || !/^[\w-]+$/.test(token)) return false;
    const f = this.file(token);
    if (!existsSync(f)) return false;
    try {
      const a = JSON.parse(readFileSync(f, "utf8"));
      return a.kind === kind && a.name === name && typeof a.expires === "number" && a.expires > this.now();
    } catch {
      return false;
    }
  }
  consume(token: string): void {
    rmSync(this.file(token), { force: true });
  }
}
