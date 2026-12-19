/**
 * What a release confirmation has to say (#114, #157, #201). The owner names the version, and either covers the crate by
 * name, names a publication-order file at the tag, or names a **range** ("cbrng to tenferro-linalg") with an optional
 * **exception list** ("mpi / mpi-capi / hdf5 excepted") resolved against that order file. A range that cannot be resolved
 * refuses every crate (not only the ones after the first): a half-published release cannot be withdrawn.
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
const NAME = "[a-z][a-z0-9_-]{1,}";
const FILE = "[\\w./-]+\\.(?:txt|toml|md|json|lock|py|sh|ya?ml|rs)";

/** The path of a publication-order file the message names, when it points at the tag. */
export function orderFileOf(said: string): string | undefined {
  const m = /(?:release|publication|publish(?:ing)?)\s+order(?:\s+(?:of|in|file))?\s*[:=]?\s*[`'"]?([\w./-]+\.(?:txt|toml|md|json|lock|py|sh|ya?ml|rs))/i.exec(said)
    ?? /[`'"]?([\w./-]+\.(?:txt|toml|md|json|lock|py|sh|ya?ml|rs))[`'"]?\s+(?:at|in)\s+the\s+tag\b/i.exec(said)
    // Japanese: "<file> の順に / の順で / に従って", possibly with "Phase 3" between the file and the phrase (#201).
    ?? new RegExp(`(${FILE})[^。\\n]{0,30}?(?:の順|順に|順で|順番|に従)`, "i").exec(said)
    ?? new RegExp(`(?:順|順番|order)[^。\\n]{0,20}?(${FILE})`, "i").exec(said);
  return m?.[1];
}

/** A range the message names: "cbrng〜tenferro-linalg", "cbrng から tenferro-linalg まで", "cbrng through tenferro-linalg". */
export function rangeOf(said: string): { from: string; to: string; text: string } | undefined {
  const STOP = new Set(["workdir", "publish", "release", "version", "tag", "crate", "crates", "from", "through", "order", "script", "scripts", "phase"]);
  const pats = [
    new RegExp(`(?:^|[^A-Za-z0-9_-])(${NAME})\\s*(?:〜|～)\\s*(${NAME})(?![A-Za-z0-9_-])`, "i"),
    new RegExp(`(?:^|[^A-Za-z0-9_-])(${NAME})\\s*から\\s*(${NAME})(?:\\s*まで)?(?![A-Za-z0-9_-])`, "i"),
    new RegExp(`(?:from\\s+)?\\b(${NAME})\\s+(?:through|to)\\s+(${NAME})\\b`, "i"),
  ];
  for (const p of pats) {
    const m = p.exec(said);
    if (!m) continue;
    if (STOP.has(m[1].toLowerCase()) || STOP.has(m[2].toLowerCase())) continue;
    return { from: m[1], to: m[2], text: m[0] };
  }
  return undefined;
}

/** The crates the message excepts from the approval ("mpi / mpi-capi / hdf5 除く", "except mpi, mpi-capi and hdf5"). */
export function exceptionsOf(said: string): string[] {
  const out = new Set<string>();
  const add = (s: string) => {
    for (const t of s.split(/[\s/・,]+/)) {
      const w = t.replace(/^[（(]+|[）)]+$/g, "").toLowerCase();
      if (/^[a-z][a-z0-9_-]+$/.test(w) && !["and", "the", "crate", "crates", "except", "excluding"].includes(w)) out.add(w);
    }
  };
  const jp = /([^\n。]*?)[（(]?\s*(?:は|を|が)?\s*(?:除く|除外)/.exec(said);
  if (jp) {
    // Only the clause right before 除く: "（cbrng〜tenferro-linalg、mpi / mpi-capi / hdf5 除く）" excepts mpi, mpi-capi, hdf5,
    // not the range end that shares the parentheses.
    const tail = jp[1].split(/[、,（(]/).pop() ?? "";
    add(tail);
  }
  for (const m of said.matchAll(/(?:except|excluding|other than|but not)\s+([^.;\n]+)/gi)) add(m[1]);
  return [...out];
}

const nameMatches = (crate: string, token: string): boolean => {
  const c = crate.toLowerCase();
  const t = token.toLowerCase();
  return c === t || c.endsWith(`-${t}`) || t.endsWith(`-${c}`);
};
const mentioned = (text: string, crate: string): boolean =>
  new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(crate)}([^A-Za-z0-9_-]|$)`).test(text);

/** The crate-name tokens of an order file, in the order they appear (the markdown list or the script's list). */
function orderTokens(body: string): string[] {
  return [...body.matchAll(/\b([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\b/g)].map((m) => m[1].toLowerCase());
}

/** A refusal, or undefined when the confirmation covers `crate` at `version`. An empty `said` means the program could not read
 * the owner's words here; it leaves the check to the caller, which already required the step itself. */
export async function approvalRefusal(a: ApprovalCheck): Promise<string | undefined> {
  const said = a.said;
  if (!said) return undefined;
  if (!said.includes(a.version)) return `refused: the owner's confirmation (${said.slice(0, 200)}) does not name the version ${a.version}: the approval must say which version (#114)`;
  const excepted = exceptionsOf(said).some((x) => nameMatches(a.crate, x));
  if (excepted) return `refused: the owner's confirmation (${said.slice(0, 200)}) excepts ${a.crate}: it does not cover this crate (#201)`;
  const range = rangeOf(said);
  const file = orderFileOf(said);
  // A crate named explicitly, outside the range phrase, is covered whatever order file resolution says.
  const explicitText = range ? said.replace(range.text, " ") : said;
  if (mentioned(explicitText, a.crate)) return undefined;
  if (range) {
    // Resolve the range against the order file: the crates between the two endpoints in that file's order (#201).
    if (!file || !a.readFile) {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to} but no publication-order file at ${a.tag} to resolve it: name the crates, or an order file at ${a.tag} that lists them. No crate is published until the range resolves (#201).`;
    }
    const body = await a.readFile(file).catch(() => undefined);
    if (typeof body !== "string") {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to} and the order file ${file}, which could not be read at ${a.tag}: nothing is published until the range resolves (#201)`;
    }
    const tokens = orderTokens(body);
    const iFrom = tokens.findIndex((t) => nameMatches(t, range.from));
    const iTo = tokens.findIndex((t) => nameMatches(t, range.to));
    if (iFrom < 0 || iTo < 0) {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to} and the order file ${file}, but that file lists no crate names to resolve the range at ${a.tag}: name the crates, or an order file that lists them. No crate is published until the range resolves (#201).`;
    }
    const lo = Math.min(iFrom, iTo);
    const hi = Math.max(iFrom, iTo);
    const inside = tokens.slice(lo, hi + 1).some((t) => nameMatches(t, a.crate));
    if (inside) return undefined;
    return `refused: the owner's confirmation covers ${range.from} .. ${range.to} (order file ${file} at ${a.tag}), and ${a.crate} is outside that range: the approval must name this crate (#201)`;
  }
  const fileBody = file && a.readFile ? await a.readFile(file).catch(() => undefined) : undefined;
  if (fileBody !== undefined) {
    if (typeof fileBody === "string" && orderTokens(fileBody).some((t) => nameMatches(t, a.crate))) return undefined;
    if (typeof fileBody === "string") return `refused: the owner's confirmation names the publication order in ${file}, but ${a.crate} is not in that order at ${a.tag}: the approval does not cover this crate (#157)`;
  }
  return `refused: the owner's confirmation (${said.slice(0, 200)}) does not name ${a.crate}, and names no publication-order file that lists it: the approval must say which crates, or the order file at ${a.tag} (#114)`;
}
