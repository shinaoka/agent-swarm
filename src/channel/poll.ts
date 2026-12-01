import { MatrixClient, MatrixError, type MatrixEvent } from "./matrix.js";

export interface PollOptions {
  /** Server-side hold time of one sync request. */
  pollTimeoutMs?: number;
  /** First retry delay after a failed sync; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  log?: (line: string) => void;
}

/**
 * The long-poll loop over the job's room. `onEvent` is awaited for each event in order. Returns when `signal` aborts
 * (true) or the token is refused (false): a refused token cannot be retried.
 */
export async function pollRoom(matrix: MatrixClient, onEvent: (ev: MatrixEvent) => Promise<void>, signal: AbortSignal, o: PollOptions = {}): Promise<boolean> {
  const log = o.log ?? (() => {});
  const pollMs = o.pollTimeoutMs ?? 30_000;
  let since: string | undefined;
  let delay = o.retryMs ?? 1000;
  const maxDelay = o.maxRetryMs ?? 30_000;
  while (!signal.aborted) {
    try {
      // The first request does not wait: the thread's opening message may already be there.
      const r = await matrix.sync(since, since === undefined ? 0 : pollMs, signal);
      since = r.nextBatch;
      delay = o.retryMs ?? 1000;
      for (const ev of r.events) {
        try { await onEvent(ev); } catch (e) { log(`handling ${ev.event_id} failed: ${(e as Error).message}`); }
      }
    } catch (e) {
      if (signal.aborted) return true;
      if (e instanceof MatrixError && (e.status === 401 || e.status === 403)) { log(`token refused (${e.errcode})`); return false; }
      log(`sync failed: ${(e as Error).message}; retrying in ${delay} ms`);
      await new Promise<void>((res) => { const t = setTimeout(res, delay); signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });
      delay = Math.min(delay * 2, maxDelay);
    }
  }
  return true;
}
