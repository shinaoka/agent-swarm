import type { AgentMessage, StreamFn } from "@mariozechner/pi-agent-core";
import type { Model } from "@mariozechner/pi-ai";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executeRun, type RunOutcome } from "./run.js";
import { COMPACT_AT_TOKENS, KEEP_TOKENS, type CompactionLimits } from "./session-limits.js";
import { Inbox } from "./util.js";

/**
 * #309: one continuing session per agent. The messages of an agent's runs are kept, and the next run starts from them
 * instead of from a freshly built context; it is sent only what changed since the previous run (a line diff per context
 * section) plus the wake reason. The session is compacted when it grows past a limit (#330). A switch per agent:
 * `[session] enabled = ["superagent", "lead:koushi"]`.
 */
export interface SessionSnapshot {
  /** key (heading of the section, without its counts) -> the section's text when it was last sent */
  sections: Record<string, string>;
}

export interface StoredSession {
  v: 1;
  updatedAt: string;
  /** the history after the last run, thinking blocks stripped */
  messages: AgentMessage[];
  /** the context sections last sent, for the delta of the next run */
  snapshot?: SessionSnapshot;
  /** MEMORY.md in this session (absent: a session stored before #308) */
  memo?: SessionMemo;
}

/**
 * #308: MEMORY.md is part of the system prompt, in front of the whole history, so a changed line made the provider read a
 * session of up to 250k tokens again. A session therefore keeps the text it started with in the system prompt and gets a
 * later change as lines in the run's context. The new text moves into the system prompt at the next compaction, when the
 * history is replaced anyway.
 */
export interface SessionMemo {
  /** the text in the system prompt of this session */
  base: string;
  /** the text the session knows: `base` plus the changes sent since */
  sent: string;
}

export function sessionMemo(prev: SessionMemo | undefined, now: string, fresh: boolean): { memo: SessionMemo; text: string } {
  if (!prev || fresh) return { memo: { base: now, sent: now }, text: "" };
  if (now === prev.sent) return { memo: prev, text: "" };
  const lines = (s: string) => s.split("\n").filter((l) => l.trim());
  const old = new Set(lines(prev.sent)), cur = new Set(lines(now));
  const removed = [...old].filter((l) => !cur.has(l)), added = [...cur].filter((l) => !old.has(l));
  const text = removed.length || added.length
    ? ["# MEMORY.md changed", "The MEMORY.md in your instructions is the text from the start of this session. These lines of the file were removed (-) or added (+) since you last saw it, and this is what holds now:",
        ...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)].join("\n")
    : "";
  return { memo: { base: prev.base, sent: now }, text };
}

export const SESSION_FILE = "session.json";
const SUMMARY_HEADING = "# Summary of your earlier session";

/** A rough token count (4 characters per token) of a message list; enough to decide when to compact. */
export const estimateTokens = (messages: unknown): number => Math.ceil(JSON.stringify(messages).length / 4);

/**
 * #330: the size of a session in the provider's own count: input (cached or not) and output of its last model call, with
 * the system prompt and the tools in it. The estimate alone was too low: a session reached 300k to 350k tokens before the
 * limit of 250k. A call from before the last compaction counted the old history, so it is not used.
 */
export function sessionTokens(messages: AgentMessage[]): number {
  const head = messages[0] as any;
  const since = typeof head?.content === "string" && head.content.startsWith(SUMMARY_HEADING) ? Number(head.timestamp) || 0 : -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    if (m?.role !== "assistant" || !m.usage) continue;
    const u = m.usage;
    const total = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
    if (!(total > 0)) continue; // a failed call reports nothing
    return (Number(m.timestamp) || 0) > since ? total : estimateTokens(messages);
  }
  return estimateTokens(messages);
}

export function readStoredSession(dir: string | undefined): StoredSession | undefined {
  if (!dir) return undefined;
  try {
    const s = JSON.parse(readFileSync(join(dir, SESSION_FILE), "utf8")) as StoredSession;
    return s && s.v === 1 && Array.isArray(s.messages) ? s : undefined;
  } catch { return undefined; }
}

export function writeStoredSession(dir: string | undefined, s: StoredSession): void {
  if (!dir) return;
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, SESSION_FILE), JSON.stringify(s)); } catch { /* best effort */ }
}

/** The heading key of a context section: the first line without its counts ("# Open steps (11 of 40)" -> "# Open steps"). */
export function headingKey(title: string): string {
  const line = title.split("\n")[0] ?? "";
  const i = line.indexOf(" (");
  return (i > 0 ? line.slice(0, i) : line).trim();
}

/** The `# ` sections of a context text, in order. */
export function sectionsOf(text: string): Array<{ key: string; text: string }> {
  return text.split(/\n\n(?=# )/).map((p) => ({ key: headingKey(p), text: p.trim() }));
}

export function snapshotOf(text: string): SessionSnapshot {
  const sections: Record<string, string> = {};
  for (const s of sectionsOf(text)) sections[s.key] = s.text;
  return { sections };
}

/** Sections whose whole text is state, not a line list: replaced whole when they changed. */
const FULL_SECTIONS = new Set(["# handoff.md", "# Summary of this thread so far", "# Now"]);

/**
 * What to send to a continuing session in this run: on the first run the full context (as today); afterwards only the
 * changed lines of each section that is a list (steps, instructions, messages, extra), the whole text of state sections
 * (the handoff, a thread summary) when they changed, and "Now" always. A removed line of a list is shown as `- line`,
 * an added one as `+ line`; a message section shows only its added lines.
 */
export function deltaContext(prev: SessionSnapshot | undefined, full: string): { text: string; snapshot: SessionSnapshot } {
  const cur = sectionsOf(full);
  const snapshot: SessionSnapshot = { sections: {} };
  for (const s of cur) snapshot.sections[s.key] = s.text;
  if (!prev) return { text: full, snapshot };
  const out: string[] = [];
  for (const s of cur) {
    const old = prev.sections[s.key];
    if (old === s.text) continue;
    if (old === undefined || FULL_SECTIONS.has(s.key)) { out.push(s.text); continue; }
    const oldLines = old.split("\n");
    const oldSet = new Set(oldLines);
    const newLines = s.text.split("\n");
    const newSet = new Set(newLines);
    const added = newLines.filter((l) => !oldSet.has(l));
    const removed = oldLines.filter((l) => !newSet.has(l));
    if (!added.length && !removed.length) continue;
    // messages, thread and extra sections: only what is new (a removed message is not news)
    const isList = s.key === "# Open steps" || s.key === "# Open instructions";
    const lines = [isList ? `${s.key} (changed)` : s.key, ...(isList ? removed.map((l) => `- ${l}`) : []), ...added.map((l) => `+ ${l}`)];
    out.push(lines.join("\n"));
  }
  return { text: out.length ? `# Changes since your previous run\n\n${out.join("\n\n")}` : "", snapshot };
}

/** Drop thinking blocks before storing a history: the provider's reasoning is not part of the conversation (or its cache). */
export function stripThinking(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((m: any) => {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) return m;
    const content = m.content.filter((b: any) => b?.type !== "thinking" && b?.type !== "redacted_thinking");
    return { ...m, content };
  });
}

/** The transcript of the older messages, as text for the summariser. Long tool results are clipped. */
export function transcriptOf(messages: AgentMessage[], clip = 2000): string {
  const text = (c: any): string => {
    if (typeof c === "string") return c;
    if (!Array.isArray(c)) return JSON.stringify(c ?? "");
    return c.map((b: any) => b?.type === "text" ? String(b.text ?? "") : b?.type === "toolCall" ? `[tool ${b.name} ${JSON.stringify(b.arguments ?? {}).slice(0, 500)}]` : b?.type === "thinking" ? "" : JSON.stringify(b).slice(0, 300)).filter(Boolean).join("\n");
  };
  return messages.map((m: any) => {
    const body = text(m.content);
    const label = m.role === "assistant" ? "Agent" : m.role === "toolResult" ? `Tool result (${m.toolName ?? "?"})` : "User";
    return `## ${label}\n${body.length > clip ? `${body.slice(0, clip)}\n[${body.length - clip} more characters]` : body}`;
  }).join("\n\n");
}

export interface CompactDeps {
  dir: string;
  /** #330; absent: COMPACT_AT_TOKENS and KEEP_TOKENS */
  limits?: CompactionLimits;
  model: Model<any>;
  streamFn?: StreamFn;
  transcriptPath: string;
  now: () => number;
  onCost?: (c: number) => void;
  costOf?: (usage: any, at: number, provider?: string, model?: string) => number | undefined;
  log?: (m: string) => void;
  /**
   * #309 (part 3): handoff.md is written **only** at a session compaction (and when the program stops) for an agent that
   * keeps a session: the summary is the handoff. Called with the markdown text after a compaction.
   */
  writeHandoff?: (text: string) => void;
}

const SUMMARY_PROMPT = `You summarise an agent's work session so that the agent can continue from the summary.
Keep, in this order: what was requested (and by whom), what the agent decided and did, the owner's decisions with their
reasons, what was tried and failed, and what the agent waits for and what the next steps are.
Do NOT include the current state of pull requests, workers or worker requests (the program reads those itself).
Be concise: plain text, short paragraphs, no preamble.`;

/**
 * Compaction (#309, part 3): above `compactAtTokens`, the older messages are summarised by a model call and only the last
 * ~`keepTokens` stay word for word. The full text before the compaction is kept on disk (sessions/compacted-*.json). Done
 * when a run starts, so a run always ends within the context window.
 */
export async function compactIfNeeded(o: CompactDeps & { messages: AgentMessage[] }): Promise<{ messages: AgentMessage[]; compacted: boolean }> {
  const { compactAtTokens, keepTokens } = o.limits ?? { compactAtTokens: COMPACT_AT_TOKENS, keepTokens: KEEP_TOKENS };
  const size = sessionTokens(o.messages);
  if (size < compactAtTokens) return { messages: o.messages, compacted: false };
  let keepFrom = o.messages.length;
  let kept = 0;
  for (let i = o.messages.length - 1; i >= 0; i--) {
    const t = estimateTokens([o.messages[i]]);
    if (kept + t > keepTokens) break;
    kept += t;
    keepFrom = i;
  }
  // do not start the kept tail with a tool result: it belongs to the assistant call before it
  while (keepFrom > 0 && (o.messages[keepFrom] as any)?.role === "toolResult") keepFrom--;
  const older = o.messages.slice(0, keepFrom);
  const tail = o.messages.slice(keepFrom);
  const transcript = transcriptOf(older, 4000);
  let summary = "";
  try {
    summary = (await summarizeText(transcript, o)) ?? "";
  } catch (e) {
    o.log?.(`session compaction failed: ${(e as Error).message.slice(0, 160)}`);
    return { messages: o.messages, compacted: false };
  }
  if (!summary) {
    o.log?.("session compaction produced no summary: the session is kept as it was");
    return { messages: o.messages, compacted: false };
  }
  try {
    const dir = join(o.dir, "sessions");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `compacted-${new Date(o.now()).toISOString().replace(/[:.]/g, "-")}.json`), JSON.stringify({ at: new Date(o.now()).toISOString(), messages: o.messages }));
  } catch { /* the summary is still usable */ }
  const msg: AgentMessage = { role: "user", content: `${SUMMARY_HEADING}\n\n${summary}\n\n(The last ~${estimateTokens(tail)} tokens of the session follow verbatim; the full earlier transcript is stored by the program.)`, timestamp: o.now() } as unknown as AgentMessage;
  o.log?.(`session compacted at ${size} tokens (limit ${compactAtTokens}): about ${estimateTokens(o.messages)} -> ${estimateTokens([msg, ...tail])} tokens of messages`);
  // #309 (part 3): the handoff is written here, from the summary, and not by every run.
  try { o.writeHandoff?.(`# handoff — written at the session compaction of ${new Date(o.now()).toISOString()}\n\n${summary}\n`); } catch (e) { o.log?.(`the handoff could not be written at compaction: ${(e as Error).message.slice(0, 120)}`); }
  return { messages: [msg, ...tail], compacted: true };
}

/** One model call: the session transcript in, the summary out (shared by compaction and the stop-time handoff). */
export async function summarizeText(transcript: string, o: CompactDeps): Promise<string | undefined> {
  const outcome: RunOutcome = await executeRun({
    id: `compact-${o.now()}`, model: o.model, systemPrompt: SUMMARY_PROMPT, tools: [],
    context: `Summarise this session transcript:\n\n${transcript}`, first: [], inbox: new Inbox(), idleMs: 0,
    budget: { toolCalls: 0, toolMs: 1000 }, requireAck: false, acked: () => true, handoverFraction: 0.99, maxTurns: 1,
    transcriptPath: o.transcriptPath, ...(o.streamFn ? { streamFn: o.streamFn } : {}), ...(o.onCost ? { onCost: o.onCost } : {}),
    ...(o.costOf ? { costOf: o.costOf } : {}), now: o.now,
  });
  const text = (outcome.finalText ?? "").trim();
  return text || undefined;
}

/**
 * #309 (part 3): at a program stop the handoff is written from the session, so a start that cannot read the session (or
 * reads it fresh) still has what the agent was doing. This runs in the quit path (the process exits after a short grace),
 * so it makes **no model call**: it writes the last few assistant messages of the session word for word.
 */
export function handoffAtStop(o: { dir: string }): string | undefined {
  const sess = readStoredSession(o.dir);
  if (!sess || !sess.messages.length) return undefined;
  const texts: string[] = [];
  for (let i = sess.messages.length - 1; i >= 0 && texts.length < 3; i--) {
    const m = sess.messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "assistant") continue;
    const content = m.content;
    const text = (Array.isArray(content) ? content.filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n") : String(content ?? "")).trim();
    if (text) texts.unshift(text.slice(0, 1500));
  }
  if (!texts.length) return undefined;
  return `Last words of the session before the stop:\n\n${texts.join("\n\n---\n\n")}`;
}

/** The agents that keep a continuing session, from `[session] enabled = [...]` of the project. */
export function bodyCacheKeyEnabled(cfg: { sessionBodyCacheKey?: string[] }, agent: string): boolean {
  return (cfg.sessionBodyCacheKey ?? []).includes(agent);
}

export function continuingEnabled(cfg: { sessionEnabled?: string[] }, agent: string): boolean {
  return (cfg.sessionEnabled ?? []).includes(agent);
}
