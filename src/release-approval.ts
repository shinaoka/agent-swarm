/**
 * What a release confirmation has to say (#114, #157). The owner names the version, and either each crate or a publication
 * order file at the tag. A workspace release is approved as a range ("cbrng through tenferro-linalg, 0.14.0"; "the order in
 * scripts/release-order.txt at the tag"), so requiring every crate name in the message refused the middle of a 17-crate
 * release that the owner had approved.
 */
export interface ApprovalCheck {
  /** The owner's message text (what was confirmed). */
  said: string;
  crate: string;
  version: string;
  /** The tag the release is published at (v<version> by default). */
  tag: string;
  /** Read a file at the tag, for a confirmation that names a publication-order file. */
  readFile?: (path: string) => Promise<string | undefined>;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The path of a publication-order file the message names, when it points at the tag. */
export function orderFileOf(said: string): string | undefined {
  const m = /(?:release|publication|publish(?:ing)?)\s+order(?:\s+(?:of|in|file))?\s*[:=]?\s*[`'"]?([\w./-]+\.(?:txt|toml|md|json|lock))/i.exec(said)
    ?? /[`'"]?([\w./-]+\.(?:txt|toml|md|json|lock))[`'"]?\s+(?:at|in)\s+the\s+tag\b/i.exec(said);
  return m?.[1];
}

/** A refusal, or undefined when the confirmation covers `crate` at `version`. An empty `said` means the program could not read
 * the owner's words here; it leaves the check to the caller, which already required the step itself. */
export async function approvalRefusal(a: ApprovalCheck): Promise<string | undefined> {
  const said = a.said;
  if (!said) return undefined;
  if (!said.includes(a.version)) return `refused: the owner's confirmation (${said.slice(0, 200)}) does not name the version ${a.version}: the approval must say which version (#114)`;
  if (new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(a.crate)}([^A-Za-z0-9_-]|$)`).test(said)) return undefined;
  const file = orderFileOf(said);
  if (file && a.readFile) {
    const body = await a.readFile(file).catch(() => undefined);
    if (typeof body === "string" && new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(a.crate)}([^A-Za-z0-9_-]|$)`).test(body)) return undefined;
    if (typeof body === "string") return `refused: the owner's confirmation names the publication order in ${file}, but ${a.crate} is not in that order at ${a.tag}: the approval does not cover this crate (#157)`;
  }
  return `refused: the owner's confirmation (${said.slice(0, 200)}) does not name ${a.crate}, and names no publication-order file that lists it: the approval must say which crates, or the order file at ${a.tag} (#114)`;
}
