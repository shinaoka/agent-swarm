/**
 * A relayed owner line. The owner answers a question about one lead in `#sir`, where the lead is not a member; the superagent
 * copies the line into the lead's work room with this header. The lead's `owner_confirm` accepts it **for that event id** and
 * records that the confirmation rests on the superagent's word (`relayed by <event>`), which is what happened — the owner
 * wrote it, the superagent carried it, and the ledger says both (issue #110).
 */
export const RELAY_PREFIX = "relayed-from: ";

/** The owner event id a message carries as a relay, if any: the header must start the body. */
export function relayedFrom(body: string): string | undefined {
  const first = (body ?? "").split("\n")[0] ?? "";
  if (!first.startsWith(RELAY_PREFIX)) return undefined;
  const id = first.slice(RELAY_PREFIX.length).trim();
  return /^\$[A-Za-z0-9_-]{8,}$/.test(id) ? id : undefined;
}

/** The owner's words, with the header taken off: what the lead quotes and the ledger keeps. */
export const relayedBody = (body: string): string => (body ?? "").replace(/^relayed-from: [^\n]*\n?/, "");
