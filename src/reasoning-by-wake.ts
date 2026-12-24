import type { ProjectConfig, ReasoningLevel } from "./config.js";

/**
 * #260 (owner, 2026-12-24): routine wakes do not need judgment — the superagent's `dispatch` runs and every agent's `stall`
 * runs follow fixed rules, and thinking was ~63 % of their output bytes. `[models.reasoning_by_wake]` names a level per wake
 * kind (`dispatch = "off"`, `stall = "off"`); a kind that is not listed uses `reasoningEffort`. A run that holds items of
 * several kinds — or that an owner message joins while it runs — takes the **highest** level, so an owner message is never
 * answered with thinking off.
 */
const REASONING_RANK: Record<ReasoningLevel, number> = { off: 0, low: 1, high: 2, max: 3 };

export const reasoningOrder = (a: ReasoningLevel, b: ReasoningLevel): ReasoningLevel => (REASONING_RANK[a] >= REASONING_RANK[b] ? a : b);

/** The level a run of these kinds starts at: the highest of the configured levels, the default for an unlisted kind. */
export function levelForKinds(p: ProjectConfig, kinds: Array<string | undefined>): ReasoningLevel {
  const base = ((p.custom?.reasoningEffort ?? "low") as ReasoningLevel);
  const known = REASONING_RANK[base] === undefined ? "low" : base;
  const table = p.reasoningByWake;
  const list = kinds.filter((k): k is string => typeof k === "string" && k !== "");
  if (!table || !list.length) return known;
  // Each kind's level is the table's, else the default; the highest wins, so an owner message that joins a `dispatch` run
  // raises the run to `low` (and a run of only routine kinds stays at `off`).
  let pick = known;
  let seeded = false;
  for (const k of list) {
    const level = table[k] ?? known;
    if (!seeded) { pick = level; seeded = true; continue; }
    if (REASONING_RANK[level] > REASONING_RANK[pick]) pick = level;
  }
  return pick;
}

/**
 * The level for a run that starts with `kinds` and may take more items as it runs: the value is re-read on every request, so
 * an owner message that joins a `stall` run raises the next request to its level (`low`).
 */
export class WakeLevel {
  private kinds: Array<string | undefined>;
  constructor(private readonly p: ProjectConfig, kinds: Array<string | undefined>) { this.kinds = [...kinds]; }
  get level(): ReasoningLevel { return levelForKinds(this.p, this.kinds); }
  /** Another item joined the run: the level is re-evaluated on the next request. */
  add(kind: string | undefined): void { if (kind) this.kinds.push(kind); }
}
