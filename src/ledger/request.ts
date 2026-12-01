import { DoneWhen } from "./types.js";

/** What one lead asks of another: the body of a `lead-input: upstream-request` message in `#sir`. */
export interface UpstreamRequest {
  from: string;
  repo: string;
  title: string;
  brief: string;
  done_when: DoneWhen;
  /** The requester's own waiting step. */
  step?: string;
}

export const REQUEST_HEADER = "lead-input: upstream-request";

/** The message the requester posts: the header the upstream lead's program reads, one JSON line, and the same in words. */
export function upstreamRequestMessage(r: UpstreamRequest): string {
  return `${REQUEST_HEADER}\n${JSON.stringify(r)}\n\n${r.from} asks for a change in ${r.repo}: ${r.title}\n${r.brief}`;
}

/** The request in a message's text (after the header), or the reason it cannot be read. */
export function parseUpstreamRequest(text: string): UpstreamRequest | string {
  const line = text.split("\n").find((l) => l.trim().startsWith("{"));
  if (!line) return "no request line";
  let r: any;
  try { r = JSON.parse(line); } catch { return "the request line is not JSON"; }
  for (const k of ["from", "repo", "title", "brief"]) if (typeof r?.[k] !== "string" || !r[k]) return `the request lacks ${k}`;
  if (typeof r.done_when?.type !== "string") return "the request lacks done_when";
  return r as UpstreamRequest;
}
