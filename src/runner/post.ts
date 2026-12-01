/** Matrix limits an event to 65536 bytes in all; the body gets well under that to leave room for the rest of the event. */
export const DEFAULT_MAX_POST_BYTES = 30_000;

/** Splits text into parts of at most `maxBytes` UTF-8 bytes, at a line break when one is near, never inside a character. */
export function splitText(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text) <= maxBytes) return [text];
  const parts: string[] = [];
  let rest = text;
  while (Buffer.byteLength(rest) > maxBytes) {
    let cut = 0, bytes = 0;
    for (const ch of rest) { const b = Buffer.byteLength(ch); if (bytes + b > maxBytes) break; bytes += b; cut += ch.length; }
    const nl = rest.lastIndexOf("\n", cut - 1);
    if (nl > cut / 2) cut = nl + 1;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}
