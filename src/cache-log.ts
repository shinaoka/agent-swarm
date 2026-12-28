import { appendFileSync } from "node:fs";

/** One model call, for the cache diagnostics of issue #308 (proposal 4). */
export interface CacheCall {
  /** ms since the epoch */
  t: number;
  agent: string;
  /** the per-agent session key sent to the provider (absent: none) */
  sessionId?: string;
  provider?: string;
  model?: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** the previous call's context size in this run (prompt tokens), 0 on the first call */
  prevContext: number;
  /** the provider's own id for the response, when it returns one */
  responseId?: string;
}

/**
 * #308 (proposal 4): log each call's cache numbers so the loss of cached input at the present provider can be measured
 * (session key, cached and new tokens, previous context size, response id), instead of guessed at from the total cost.
 * One JSON line per call, appended; a write failure never fails a run.
 */
export function cacheLogger(file: string, agent: string): (r: Omit<CacheCall, "agent">) => void {
  return (r) => {
    try { appendFileSync(file, JSON.stringify({ ...r, agent }) + "\n"); } catch { /* best effort */ }
  };
}
