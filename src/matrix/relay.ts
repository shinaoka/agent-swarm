/**
 * A relayed owner line. The owner answers a question about one lead in `#sir`, where the lead is not a member; the superagent
 * copies the line into the lead's work room with this header. The lead's `owner_confirm` accepts it **for that event id** and
 * records that the confirmation rests on the superagent's word (`relayed by <event>`), which is what happened — the owner
 * wrote it, the superagent carried it, and the ledger says both (issue #110).
 */
export const RELAY_PREFIX = "relayed-from: ";

/**
 * The appservice writes the mentioned ids at the start of a message body, so the relay header arrives as
 * `@lead-koushi:swarm.shinaoka relayed-from: <id>` (#181). The mention prefix is not part of the message: take it off
 * before looking at the first line, or a relay with a mention was never read as a relay.
 */
const stripMentions = (s: string): string => s.replace(/^(?:@[^\s:@]+:\S+[ \t]+)+/, "");

/** The owner event id a message carries as a relay, if any: the header must start the body (after the mention prefix). */
export function relayedFrom(body: string): string | undefined {
  const first = stripMentions(body ?? "").split("\n")[0] ?? "";
  if (!first.startsWith(RELAY_PREFIX)) return undefined;
  const id = first.slice(RELAY_PREFIX.length).trim();
  return /^\$[A-Za-z0-9_-]{8,}$/.test(id) ? id : undefined;
}

/** The owner's words, with the mention prefix and the header taken off: what the lead quotes and the ledger keeps. */
export const relayedBody = (body: string): string => stripMentions(body ?? "").replace(/^relayed-from: [^\n]*\n?/, "");
