import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "smol-toml";
import type { GithubApi } from "../github.js";
import { reposArg } from "./ref.js";

/**
 * `stall-patrol --repos …`: work that has stopped moving, in the owner's own terms (#159).
 *
 * Three findings, each with the action the program expects when it is due:
 *   - a **green, verdicted PR** that nobody merged (the lead's merge or the owner's, for an outside contributor);
 *   - an **ai-ready issue untouched** for a day (a lead with free slots starts it, asks to drop the label, or says what it
 *     waits on); a bundle PR that closes it counts as covering it;
 *   - a **PR in conflict** or red for hours.
 *
 * Only the **new or grown** items are printed: a key is remembered with the day-bucket of its age, so a patrol every four
 * hours reports an item once and again only when another day has passed (or something changed its bucket). The state is a
 * JSON file in the agent's memory (`gates/stall-patrol.json`), the same place the gate scratch lives.
 */
export interface StallFinding {
  key: string;
  repo: string;
  kind: "green-unmerged" | "untouched-ai-ready" | "conflict" | "red" | "draft-idle";
  number: number;
  ageHours: number;
  title: string;
  /** What the program expects to happen next. */
  action: string;
}

export interface StallThresholds {
  greenHours: number;
  idleHours: number;
  conflictHours: number;
  redHours: number;
  draftHours: number;
}

export const STALL_THRESHOLDS: StallThresholds = { greenHours: 2, idleHours: 24, conflictHours: 12, redHours: 6, draftHours: 24 };

export interface StallOptions {
  now?: Date;
  thresholds?: Partial<StallThresholds>;
  /** Which lead owns a repository (for the grouping line); absent: the repository stands alone. */
  leadOf?: (repo: string) => string | undefined;
  /** key → signature of what was last reported; the caller keeps it between patrols. */
  seen?: Record<string, string>;
}

const DAY = 24 * 3600_000;

/** The items that are due now, in a stable order (lead, then kind, then number). */
export async function findStalls(gh: Pick<GithubApi, "listOpen">, repos: string[], o: StallOptions = {}): Promise<StallFinding[]> {
  const now = (o.now ?? new Date()).getTime();
  const th = { ...STALL_THRESHOLDS, ...(o.thresholds ?? {}) };
  const out: StallFinding[] = [];
  const hours = (s: string | undefined) => (s ? (now - Date.parse(s)) / 3600_000 : 0);
  for (const repo of [...repos].sort()) {
    const { prs, issues } = await gh.listOpen(repo);
    // A bundle PR covers every issue its `Closes` lines name: the ai-ready queue counts those as started (#159).
    const covered = new Set<string>();
    for (const p of prs) for (const c of p.closes ?? []) { const m = /^([^#]+)#(\d+)$/.exec(c); if (m) covered.add(`${m[1]}#${m[2]}`); }
    for (const p of prs) {
      const age = hours(p.updatedAt);
      const label = `labels=${p.labels.join(",") || "-"}`;
      const verdicted = p.labels.includes("xreview:done") || p.reviewDecision === "APPROVED";
      if (!p.draft && p.checks === "success" && verdicted && age >= th.greenHours) {
        out.push({ key: `green:${repo}#${p.number}`, repo, kind: "green-unmerged", number: p.number, ageHours: age, title: p.title, action: `merge it (the lead with pr_merge; an outside contributor's PR is the owner's) — ${label}` });
      }
      if (!p.draft && p.checks === "failure" && age >= th.redHours) {
        out.push({ key: `red:${repo}#${p.number}`, repo, kind: "red", number: p.number, ageHours: age, title: p.title, action: "fix the red checks or drop the PR — " + label });
      }
      if (p.draft && age >= th.draftHours) {
        out.push({ key: `draft:${repo}#${p.number}`, repo, kind: "draft-idle", number: p.number, ageHours: age, title: p.title, action: "ready it or say what it waits on" });
      }
      // A conflicting PR is reported through the same age rule the owner's scan used (mergeable is not in PrMeta; the check
      // is the `conflict` label a patrol adds, or a red check). Kept out of `findStalls` until a source carries it.
    }
    for (const t of issues) {
      if (!t.labels.includes("ai-ready")) continue;
      const age = hours(t.updatedAt);
      if (age < th.idleHours) continue;
      if (covered.has(`${repo}#${t.number}`)) continue; // an open bundle names it in Closes
      out.push({ key: `idle:${repo}#${t.number}`, repo, kind: "untouched-ai-ready", number: t.number, ageHours: age, title: t.title, action: "start it (or bundle it), ask the owner to drop ai-ready, or record what it waits on" });
    }
  }
  return out.sort((a, b) => (o.leadOf?.(a.repo) ?? a.repo).localeCompare(o.leadOf?.(b.repo) ?? b.repo) || a.kind.localeCompare(b.kind) || a.number - b.number);
}

/** The signature an item carries in the "seen" map: its kind and the day-bucket of its age. */
export function stallSignature(f: StallFinding): string {
  return `${f.kind}:${Math.floor(f.ageHours / 24)}`;
}

/** The patrol text: only the new or grown items; `seen` is updated for the next run. */
export function stallReport(items: StallFinding[], o: { now?: Date; leadOf?: (repo: string) => string | undefined; seen?: Record<string, string>; thresholds?: Partial<StallThresholds> } = {}): { text: string; seen: Record<string, string> } {
  const seen = { ...(o.seen ?? {}) };
  const due = items.filter((f) => seen[f.key] !== stallSignature(f));
  for (const f of due) seen[f.key] = stallSignature(f);
  for (const k of Object.keys(seen)) if (!items.some((f) => f.key === k)) delete seen[k]; // finished items are forgotten
  const th = { ...STALL_THRESHOLDS, ...(o.thresholds ?? {}) };
  if (!due.length) return { text: "stall-patrol: nothing new\n", seen };
  const groups = new Map<string, StallFinding[]>();
  for (const f of due) { const lead = o.leadOf?.(f.repo) ?? f.repo; groups.set(lead, [...(groups.get(lead) ?? []), f]); }
  const lines: string[] = [];
  for (const [lead, fs] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`${lead}:`);
    for (const f of fs) lines.push(`  ${f.kind} ${f.repo}#${f.number} age=${Math.round(f.ageHours)}h "${f.title}" — ${f.action}`);
  }
  lines.push(`stall-patrol: ${due.length} new (green ≥ ${th.greenHours}h, ai-ready untouched ≥ ${th.idleHours}h, red ≥ ${th.redHours}h, draft ≥ ${th.draftHours}h)`);
  return { text: lines.join("\n") + "\n", seen };
}

/** `leadOf(repo)` from the project's `leads/*.toml`: the first lead whose `repos` names it, as the patrol is grouped. */
export function leadOfFromConfig(configDir: string): (repo: string) => string | undefined {
  const map = new Map<string, string>();
  const dir = join(configDir, "leads");
  const ids = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".toml")).map((f) => f.slice(0, -5)).sort() : [];
  for (const id of ids) {
    try {
      const t = parse(readFileSync(join(dir, `${id}.toml`), "utf8")) as { repos?: unknown };
      if (!Array.isArray(t.repos)) continue;
      for (const r of t.repos) if (typeof r === "string" && !map.has(r)) map.set(r, `lead-${id}`);
    } catch { /* a bad config is another gate's finding */ }
  }
  return (repo) => map.get(repo);
}

/** The gate entry point: runs `findStalls` and `stallReport`, keeping the seen map in the agent's memory. */
export async function stallPatrol(args: string[], gh: Pick<GithubApi, "listOpen">, o: { now?: Date; leadOf?: (repo: string) => string | undefined; readSeen?: () => Record<string, string>; writeSeen?: (s: Record<string, string>) => void } = {}): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("stall-patrol needs --repos owner/name[,owner/name]");
  const items = await findStalls(gh, repos, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}) });
  const { text, seen } = stallReport(items, { ...(o.now ? { now: o.now } : {}), ...(o.leadOf ? { leadOf: o.leadOf } : {}), seen: o.readSeen?.() ?? {} });
  o.writeSeen?.(seen);
  return text;
}
