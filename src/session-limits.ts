/**
 * #330: when a continuing session is compacted, in the provider's tokens, and how much of it stays word for word.
 * `[session]` of the project sets both, for all agents or for one (read by `config.ts`, used by `continuing.ts`).
 */
export interface CompactionLimits { compactAtTokens: number; keepTokens: number }
export interface SessionCompaction { all: Partial<CompactionLimits>; agents: Record<string, Partial<CompactionLimits>> }

export const COMPACT_AT_TOKENS = 250_000;
export const KEEP_TOKENS = 20_000;
/** The system prompt and the tools count too (about 35k tokens): a smaller limit would compact at every run. */
export const MIN_COMPACT_AT_TOKENS = 60_000;

/** The limits of one agent: its own, else the project's, else the defaults. */
export function compactionLimits(cfg: { sessionCompaction?: SessionCompaction }, agent: string): CompactionLimits {
  return { compactAtTokens: COMPACT_AT_TOKENS, keepTokens: KEEP_TOKENS, ...cfg.sessionCompaction?.all, ...cfg.sessionCompaction?.agents[agent] };
}
