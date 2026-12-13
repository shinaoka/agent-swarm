import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Clock } from "../util.js";

export type Outcome = "granted" | "refused" | "failed";

export interface AuditLine {
  time: string;
  /** A configured caller's name, or "?" when the peer did not prove one. */
  caller: string;
  request: string;
  args: Record<string, unknown>;
  outcome: Outcome;
  reason: string;
  /** What the refusal said (its first 300 characters): the reason code alone does not name the valid slots (#134). */
  detail?: string;
}

/**
 * The arguments that are safe to record, per request, chosen by name: a field that is not listed is not written,
 * so a new argument can never leak into the file by being added. Text typed into a worker is recorded as its
 * length, and the owner's approval token as "present".
 */
export function safeArgs(request: string, a: Record<string, unknown>): Record<string, unknown> {
  const pick = (...keys: string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined && (typeof a[k] === "string" || typeof a[k] === "number")).map((k) => [k, typeof a[k] === "string" ? (a[k] as string).slice(0, 200) : a[k]]));
  switch (request) {
    case "worker_spawn": return { ...pick("kind", "slot", "lead", "step"), ...(typeof a.brief === "string" ? { brief: `${a.brief.length} characters` } : {}), ...(Array.isArray(a.repos) ? { repos: a.repos.filter((r) => typeof r === "string").join(",").slice(0, 400) } : {}), ...(a.approval !== undefined ? { approval: "present" } : {}) };
    case "worker_tail": return pick("name", "lines");
    case "worker_send": return { ...pick("name"), ...(typeof a.text === "string" ? { text_length: a.text.length } : {}) };
    case "worker_kill": return pick("name");
    default: return {};
  }
}

/** `dispatch.jsonl`: append-only, one line per request, granted or refused. */
export class DispatchAudit {
  constructor(private path: string, private clock: Clock = () => new Date()) {
    mkdirSync(dirname(path), { recursive: true });
  }

  /** Throws when the file cannot be appended to. */
  record(line: Omit<AuditLine, "time">): void {
    appendFileSync(this.path, JSON.stringify({ time: this.clock().toISOString(), ...line }) + "\n", { mode: 0o600 });
  }

  /** Whether a line could be written now. A request that could not be recorded is not served. */
  writable(): boolean {
    try {
      appendFileSync(this.path, "", { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  }
}
