import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * #309 (part 4): what the superagent's worker queue holds, published in the shared project state so a lead can check
 * what its waiting steps still wait for. "A lead waited for a request that no longer existed in the queue" (the request
 * had been refused or answered while the step still waited) was invisible to the lead's own ledger: the program tells
 * it, and the stall wake reports it within the ten-minute check.
 */
export const QUEUE_SNAPSHOT_FILE = "worker-queue.json";

export interface QueueSnapshot {
  /** when the snapshot was taken, ISO */
  at: string;
  /** the ids of the requests still waiting for an answer */
  pending: string[];
}

export function writeQueueSnapshot(dir: string | undefined, pending: string[], now: Date): void {
  if (!dir) return;
  try { writeFileSync(join(dir, QUEUE_SNAPSHOT_FILE), JSON.stringify({ at: now.toISOString(), pending }) + "\n"); } catch { /* best effort */ }
}

export function readQueueSnapshot(dir: string | undefined): QueueSnapshot | undefined {
  if (!dir) return undefined;
  try {
    const s = JSON.parse(readFileSync(join(dir, QUEUE_SNAPSHOT_FILE), "utf8")) as QueueSnapshot;
    return Array.isArray(s.pending) ? s : undefined;
  } catch { return undefined; }
}
