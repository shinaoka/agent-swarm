import { parse as parseToml } from "smol-toml";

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
  /** The repository the crate is published from (owner/name), when the caller knows it (#207). */
  repo?: string;
  /** The ref (a commit sha, or the tag when it could not be dereferenced) the reader reads: named in a failed read (#208). */
  ref?: string;
  /** Read a file at the tag, for a confirmation that names a publication-order file. */
  readFile?: (path: string) => Promise<string | undefined>;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * #234: a value from `smol-toml` is a **null-prototype object** when it is a table, and `String()` on one throws
 * "Cannot convert object to primitive value" (exactly the error #209 hit with `version.workspace = true`, and what the
 * publish path must never do again). Only a real string is a string here; anything else is undefined.
 */
const textOf = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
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

/**
 * A range the message names: "cbrng〜tenferro-linalg", "cbrng から tenferro-linalg まで", "cbrng through tenferro-linalg".
 * #221: a bare から without まで is not a range (「tensor4all/tenferro-rs から tenferro-fft を消す」 is "from a repository").
 */
export function rangeOf(said: string): { from: string; to: string; text: string } | undefined {
  const STOP = new Set(["workdir", "publish", "release", "version", "tag", "crate", "crates", "from", "through", "order", "script", "scripts", "phase"]);
  const pats = [
    new RegExp(`(?:^|[^A-Za-z0-9_-])(${NAME})\\s*(?:〜|～)\\s*(${NAME})(?![A-Za-z0-9_-])`, "i"),
    new RegExp(`(?:^|[^A-Za-z0-9_-])(${NAME})\\s*から\\s*(${NAME})\\s*まで(?![A-Za-z0-9_-])`, "i"),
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
  const jp = /([^\n。]*?)[（(]?\s*(?:は|を|が)?\s*(?:除く|除外|出さない|対象外)/.exec(said);
  if (jp) {
    // Only the clause right before 除く: "（cbrng〜tenferro-linalg、mpi / mpi-capi / hdf5 除く）" excepts mpi, mpi-capi, hdf5,
    // not the range end that shares the parentheses.
    const tail = jp[1].split(/[、,（(]/).pop() ?? "";
    add(tail);
  }
  for (const m of said.matchAll(/(?:except|excluding|other than|but not)\s+([^.;\n]+)/gi)) add(m[1]);
  return [...out];
}

/** Does the approval except this crate (exact or a `-suffix` match)? */
export const approvalExcepts = (said: string, crate: string): boolean => exceptionsOf(said).some((x) => nameMatches(crate, x));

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

export interface CountHit { n: number; context: string; scope?: string; reason?: string; }
export interface CountInfo { used?: number; conflict?: string; hits: CountHit[]; }

/**
 * The crate count the message gives for this version (#207, #211). A count inside a clause about **another version**
 * ("他の 6 crate は 0.22.0 のまま") or saying the crates are not published ("のまま", "stay", "excluded", "not publish",
 * "出さない") is not this release's count. Several counts: prefer one whose clause names the approved version; if they
 * still conflict, refuse listing every count found.
 */
export function crateCountInfo(said: string, version?: string): CountInfo {
  const clean = (version ?? "").replace(/^v/, "");
  const versionsIn = (t: string) => [...t.matchAll(/(?<![0-9.])(\d+\.\d+\.\d+)(?![0-9.])/g)].map((x) => x[1]);
  const hits: CountHit[] = [];
  for (const m of said.matchAll(/(?:^|[^0-9.])(\d+)\s*(?:個|つの?|crates?|packages?)\b/gi)) {
    const idx = (m.index ?? 0) + m[0].indexOf(m[1]);
    // The clause: inside parentheses, the parentheses and the text just before them; otherwise the text between
    // delimiters around the count.
    let depth = 0;
    let open = -1;
    for (let i = idx - 1; i >= 0; i--) {
      const c = said[i];
      if (c === ")" || c === "）") depth++;
      else if (c === "(" || c === "（") { if (depth === 0) { open = i; break; } depth--; }
    }
    let close = -1;
    if (open >= 0) {
      let d = 0;
      for (let j = open + 1; j < said.length; j++) {
        const c = said[j];
        if (c === "(" || c === "（") d++;
        else if (c === ")" || c === "）") { if (d === 0) { close = j; break; } d--; }
      }
    }
    const delims = "\n。,、;；()（）";
    let start = 0;
    const from = open >= 0 ? open : idx;
    for (let i = from - 1; i >= 0; i--) { if (delims.includes(said[i])) { start = i + 1; break; } }
    let end = said.length;
    const after = open >= 0 && close >= 0 ? close + 1 : idx;
    for (let i = after; i < said.length; i++) { if (delims.includes(said[i])) { end = i; break; } }
    const core = open >= 0 && close >= 0 ? said.slice(open + 1, close) : "";
    const scope = open >= 0 ? `${said.slice(start, open)} ${core}` : said.slice(start, end);
    const context = (open >= 0 ? core : said.slice(start, end)).trim().slice(0, 100);
    const coreVersions = versionsIn(core);
    const scopedVersions = versionsIn(scope);
    let reason: string | undefined;
    if (clean) {
      if (coreVersions.length ? coreVersions.some((v) => v !== clean) : scopedVersions.some((v) => v !== clean)) reason = "it names another version";
      else if (/のまま|まま|stay|stays|unchanged|excluded|not\s+published|not\s+publish|do not publish|出さない|除く|対象外/i.test(scope)) reason = "it says the crates are not published";
    }
    hits.push({ n: Number(m[1]), context, scope, ...(reason ? { reason } : {}) });
  }
  const candidates = hits.filter((h) => !h.reason);
  if (!candidates.length) return { hits };
  const versioned = clean ? candidates.filter((h) => versionsIn(h.scope ?? "").includes(clean)) : [];
  const pool = versioned.length ? versioned : candidates;
  const ns = [...new Set(pool.map((h) => h.n))];
  if (ns.length > 1) {
    return { hits, conflict: `the owner's confirmation gives several crate counts for ${version ?? "this release"} (${hits.map((h) => `${h.n} crate in "${h.context}"${h.reason ? ` — ignored: ${h.reason}` : ""}`).join("; ")}): say which count applies` };
  }
  return { used: ns[0], hits };
}

/** The crate count that applies to this version, or undefined when none does or several conflict. */
export function crateCountOf(said: string, version?: string): number | undefined {
  return crateCountInfo(said, version).used;
}

interface WorkspaceSet { names: string[]; error?: string; }

/**
 * Every publishable workspace member at `a.tag` whose version is the approved `a.version` (#207): the owner may approve a
 * release by its and a count ("t4a-gemm 0.22.0（7 crate）") instead of listing every crate. A member that says
 * `publish = false` (or an empty publish list) is left out; a member whose version differs is another release.
 */
async function workspaceSet(a: ApprovalCheck): Promise<WorkspaceSet> {
  const version = a.version.replace(/^v/, "");
  if (!a.readFile) return { names: [], error: "no file reader" };
  let root: any;
  try {
    const text = await a.readFile("Cargo.toml");
    if (typeof text !== "string") return { names: [], error: `no Cargo.toml was read at ${a.ref ?? a.tag} (tag ${a.tag}); the reader returned nothing` };
    root = parseToml(text);
  } catch (e) {
    return { names: [], error: `Cargo.toml could not be read or parsed at ${a.ref ?? a.tag} (tag ${a.tag}): ${(e as Error).message}` };
  }
  const members = Array.isArray(root?.workspace?.members) ? (root.workspace.members as unknown[]).filter((x): x is string => typeof x === "string") : undefined;
  const names: string[] = [];
  // `publish = { workspace = true }` is an inherited table, not "unpublished": a null-prototype object compared with
  // `=== false` is false and `Array.isArray` is false, so the table form falls through as published (what it means).
  const unpublished = (p: any) => p?.publish === false || (Array.isArray(p?.publish) && p.publish.length === 0);
  // A member may inherit its version (`version.workspace = true`), which the TOML parser gives as an object (#209: coercing
  // that object to a string threw "Cannot convert object to primitive value").
  const inherited = textOf(root?.workspace?.package?.version);
  const versionOf = (p: any): string | undefined => {
    if (typeof p?.version === "string") return p.version;
    if (p?.version && typeof p.version === "object" && (p.version as any).workspace === true) return inherited;
    return undefined;
  };
  if (members) {
    for (const m of members) {
      if (m.includes("*")) return { names, error: `the workspace member ${m} is a glob: the crate set cannot be resolved from the tag` };
      let pkg: any;
      try {
        const text = await a.readFile(`${m.replace(/\/+$/, "")}/Cargo.toml`);
        if (typeof text !== "string") continue;
        pkg = (parseToml(text) as any)?.package;
      } catch { continue; }
      if (!pkg || unpublished(pkg)) continue;
      const v = versionOf(pkg);
      const name = textOf(pkg.name);
      if (typeof v === "string" && v.replace(/^v/, "") === version && name) names.push(name);
    }
    return { names };
  }
  // A single-package repository: the root Cargo.toml is the crate (hostbuf 0.1.1).
  const pkg = root?.package;
  const v = versionOf(pkg);
  if (pkg && !unpublished(pkg) && typeof v === "string" && v.replace(/^v/, "") === version && typeof pkg.name === "string") return { names: [pkg.name] };
  return { names: [] };
}

/**
 * One owner message may hold several approval items ("p775.2: t4a-cuda-kernels 0.7.0 …。p763.9: cpueinsum 0.21.0 …";
 * or a resume line listing three releases) (#210). Split at newlines, "。", ";" and a "、" outside parentheses: each
 * item is checked on its own, so the count or tag of one release is never applied to another.
 */
export function approvalItems(said: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < said.length; i++) {
    const ch = said[i];
    if (ch === "(" || ch === "（" || ch === "[" || ch === "【") depth++;
    else if ((ch === ")" || ch === "）" || ch === "]" || ch === "】") && depth > 0) depth--;
    const split = depth === 0 && (ch === "\n" || ch === "。" || ch === ";" || ch === "；" || ch === "、");
    if (split) { if (cur.trim()) out.push(cur.trim()); cur = ""; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** The item of an owner message that names this crate (or its repository), for a check about this crate (#210). */
export function approvalTextFor(said: string, crate: string, repo?: string, version?: string): string {
  const items = approvalItems(said);
  if (items.length <= 1) return said;
  const base = repo?.split("/").pop();
  const named = (item: string) => mentioned(item, crate) || (base ? mentioned(item, base) : false);
  let hits = items.filter(named);
  if (hits.length > 1 && version) {
    const withVersion = hits.filter((x) => x.includes(version));
    if (withVersion.length) hits = withVersion;
  }
  return hits.length >= 1 ? hits.join("\n") : said;
}

/** A refusal, or undefined when the confirmation covers `crate` at `version`. An empty `said` means the program could not read
 * the owner's words here; it leaves the check to the caller, which already required the step itself. */
export async function approvalRefusal(a: ApprovalCheck): Promise<string | undefined> {
  if (!a.said) return undefined;
  // #210: one owner message may hold several approval items (one per release/step). The item about this crate carries its
  // count and tag; the version, range and order-file names are read from the whole message (a range lists no crate).
  const whole = a.said;
  const said = approvalTextFor(whole, a.crate, a.repo, a.version);
  if (!whole.includes(a.version)) return `refused: the owner's confirmation (${whole.slice(0, 200)}) does not name the version ${a.version}: the approval must say which version (#114)`;
  // The item's exceptions when it has its own; otherwise the whole message's (a range approval puts them in another item).
  const exc = exceptionsOf(said).length ? exceptionsOf(said) : exceptionsOf(whole);
  if (exc.some((x) => nameMatches(a.crate, x))) return `refused: the owner's confirmation (${said.slice(0, 200)}) excepts ${a.crate}: it does not cover this crate (#201)`;
  let range = rangeOf(whole);
  const file = orderFileOf(whole);
  // A crate named explicitly, outside the range phrase, is covered whatever order file resolution says. #221: an explicit
  // name is the strongest signal, and a range phrase about something else in the same message (removing crates from
  // another repository) must not cancel an approval that names every crate. With the crate explicit, the range is
  // dropped and the count/name checks below decide.
  const explicitText = range ? whole.replace(range.text, " ") : whole;
  const rangeNote = range ? ` (matched "${range.text}")` : "";
  if (range && mentioned(explicitText, a.crate)) range = undefined;
  if (range) {
    // Resolve the range against the order file: the crates between the two endpoints in that file's order (#201).
    if (!file || !a.readFile) {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to}${rangeNote} but no publication-order file at ${a.tag} to resolve it: name the crates, or an order file at ${a.tag} that lists them. No crate is published until the range resolves (#201).`;
    }
    const body = await a.readFile(file).catch(() => undefined);
    if (typeof body !== "string") {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to}${rangeNote} and the order file ${file}, which could not be read at ${a.tag}: nothing is published until the range resolves (#201)`;
    }
    const tokens = orderTokens(body);
    const iFrom = tokens.findIndex((t) => nameMatches(t, range.from));
    const iTo = tokens.findIndex((t) => nameMatches(t, range.to));
    if (iFrom < 0 || iTo < 0) {
      return `refused: the owner's confirmation names the range ${range.from} .. ${range.to}${rangeNote} and the order file ${file}, but that file lists no crate names to resolve the range at ${a.tag}: name the crates, or an order file that lists them. No crate is published until the range resolves (#201)`;
    }
    const lo = Math.min(iFrom, iTo);
    const hi = Math.max(iFrom, iTo);
    const inside = tokens.slice(lo, hi + 1).some((t) => nameMatches(t, a.crate));
    if (inside) return undefined;
    return `refused: the owner's confirmation covers ${range.from} .. ${range.to}${rangeNote} (order file ${file} at ${a.tag}), and ${a.crate} is outside that range: the approval must name this crate (#201)`;
  }
  // #207 A: the owner named the release (the repository / workspace name) and/or a count ("7 crate") instead of every
  // crate: resolve the publishable workspace members at the tag whose version is the approved one, apply the exceptions,
  // and require the count to match. On a mismatch the refusal lists the resolved names, so one reply settles it. This
  // runs before the explicit-name shortcut: the repository name can itself be a crate name ("t4a-gemm 0.22.0（7 crate）"),
  // and the count must still match the tag.
  const base = a.repo?.split("/").pop();
  const countInfo = crateCountInfo(said, a.version);
  if (countInfo.conflict) return `refused: ${countInfo.conflict} (#211)`;
  const count = countInfo.used;
  if (!range && (count !== undefined || (base ? mentioned(said, base) : false))) {
    const ws = await workspaceSet(a);
    if (ws.error) {
      return `refused: the owner's confirmation names the release at ${a.tag} but the crate set could not be resolved there (${ws.error}): name the crates, or use a tag whose Cargo.toml lists them (#207)`;
    }
    const names = ws.names.filter((n) => !exc.some((x) => nameMatches(n, x)));
    // A message that lists the crates by name (two or more of the resolved names appear) is an explicit-list approval:
    // its count may be "the remaining 16" rather than the workspace total, so do not apply the set rule to it. A message
    // that names at most its workspace crate ("t4a-gemm 0.22.0") or only a count is resolved as a set.
    const listed = names.filter((n) => mentioned(said, n)).length;
    if (listed < 2) {
      if (count !== undefined && names.length !== count) {
        return `refused: the owner's confirmation says ${count} crate(s) at ${a.version}, but the workspace at ${a.tag} has ${names.length} publishable crate(s) at that version (${names.join(", ") || "none"}): name the crates you mean, or correct the count (#207)`;
      }
      if (names.some((n) => nameMatches(n, a.crate))) return undefined;
      return `refused: the workspace at ${a.tag} publishes these crate(s) at ${a.version}: ${names.join(", ") || "(none)"}; ${a.crate} is not one of them (#207)`;
    }
  }
  if (mentioned(explicitText, a.crate)) return undefined;
  const fileBody = file && a.readFile ? await a.readFile(file).catch(() => undefined) : undefined;
  if (fileBody !== undefined) {
    if (typeof fileBody === "string" && orderTokens(fileBody).some((t) => nameMatches(t, a.crate))) return undefined;
    if (typeof fileBody === "string") return `refused: the owner's confirmation names the publication order in ${file}, but ${a.crate} is not in that order at ${a.tag}: the approval does not cover this crate (#157)`;
  }
  return `refused: the owner's confirmation (${said.slice(0, 200)}) does not name ${a.crate}, and names no publication-order file that lists it: the approval must say which crates, or the order file at ${a.tag} (#114)`;
}
