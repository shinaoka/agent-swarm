import { appendFileSync } from "node:fs";
import { AgentEvent, AgentMessage, AgentTool, StreamFn, runAgentLoop } from "@mariozechner/pi-agent-core";
import { Message, Model, getEnvApiKey } from "@mariozechner/pi-ai";
import { customApiKey } from "./model.js";
import { Inbox, ensureDir, withTimeout } from "./util.js";
import { dirname } from "node:path";

/** One thing that reached a lane: a message, a gate's diff, a result, a ready step, a stall report. */
export interface InboundItem {
  kind: "owner" | "other" | "gate" | "subagent_result" | "step_ready" | "stall" | "digest" | "system"
  // lead lanes: a question or report, a debrief to record, the difference a patrol gate found
  | "ask" | "debrief" | "patrol_diff" | "worker_event" | "upstream_request"
  // the superagent's dispatch lane: worker requests are waiting
  | "dispatch";
  text: string;
  /** Program wakes may expire while held. Only the originating daemon supplies this local callback. */
  refresh?: () => string | undefined;
  eventId?: string;
  senderId?: string;
  /** The room the message came in; a lead replies there. */
  roomId?: string;
  /** The message came in a DM of the owner and this agent: it is answered there. */
  dm?: boolean;
  /** The message asks for no reply (a hand-off, a worker's report): the run is not nudged, and no sentence is posted, when it ends without one. */
  noReply?: boolean;
  /** The thread the message belongs to; its cursor moves when the message is handled. */
  thread?: string;
  /** When the transport pushed the message to the program (ms since the epoch), if it can tell. */
  receivedMs?: number;
}

/** Refresh after acquiring a serial lane and on mid-run deliveries, before building model messages. */
export function liveItems(items: InboundItem[]): InboundItem[] {
  return items.flatMap(item => {
    if (!item.refresh) return [item];
    const { refresh, ...original } = item;
    const text = refresh();
    return text ? [{ ...original, text }] : [];
  });
}

/** The run log line for the time from the oldest pushed mention among `first` to the start of the run; nothing when none was pushed. */
export function mentionToRun(first: InboundItem[], started: Date): string[] {
  const got = first.map((i) => i.receivedMs).filter((t): t is number => typeof t === "number");
  return got.length ? [`mention-to-run: ${Math.max(0, started.getTime() - Math.min(...got))} ms`] : [];
}

export function formatItem(i: InboundItem): string {
  const from = `${i.senderId}, event ${i.eventId}`;
  const who = i.kind === "owner" ? `owner, event ${i.eventId}` : i.kind === "other" || i.kind === "ask" ? from : i.kind === "debrief" || i.kind === "patrol_diff" || i.kind === "worker_event" || i.kind === "upstream_request" ? `${i.kind} from ${from}` : i.kind;
  const thread = i.thread && i.thread !== i.eventId ? `, reply in thread ${i.thread}` : "";
  return `[${who}${thread}]\n${i.text}`;
}

/** A message the run must answer: the owner's, or a lead's question. */
export const needsAnswer = (i: InboundItem): boolean => !i.noReply && (i.kind === "owner" || i.kind === "ask");

export interface RunOptions {
  id: string;
  model: Model<any>;
  systemPrompt: string;
  tools: AgentTool<any>[];
  /** First user message: the context the run starts from. */
  context: string;
  first: InboundItem[];
  inbox: Inbox<InboundItem>;
  /** Idle time after which a finished thread run ends; 0 ends at once. */
  idleMs: number;
  budget: { toolCalls: number; toolMs: number };
  /** The first reply must reach the owner before anything else happens. */
  requireAck: boolean;
  acked: () => boolean;
  /** Tools that stay usable when the budget is spent: they let the run answer and record. */
  budgetExempt?: string[];
  /** A tool call that takes longer fails like any other tool failure; the run goes on. Default 120 s. */
  toolTimeoutMs?: number;
  handoverFraction: number;
  /** Hard cap on assistant turns in this run; the run ends with status "limit". */
  maxTurns?: number;
  /**
   * #309 (part 5): how many times a run cut at the turn cap may continue in place. The history is already in the context,
   * so it continues where it stopped instead of repeating its look-ups; the cap counts afresh for each segment.
   */
  continueAfterLimit?: number;
  /** #309: the messages of this agent's continuing session before this run (oldest first); the context is appended after them. */
  history?: AgentMessage[];
  /** The whole run is cut at this point (default twenty minutes): a call that never returns must not hold the lane. */
  runDeadlineMs?: number;
  /** Passed to the transport as the model's thinking effort ("low", "high", "max"); absent: the endpoint's default. */
  reasoningEffort?: string;
  /**
   * The conversation's id: sent as `options.sessionId` (pi-ai's affinity headers) and in `sessionHeader` when the model
   * configures one (`CommandCode-Session-Id`): one id per thread, reused across its turns so the provider can cache.
   */
  sessionId?: string;
  /** The header the session id goes into (the model's `session_header`); absent: only pi-ai's own affinity headers. */
  sessionHeader?: string;
  /** #308: send the session id as `prompt_cache_key` in the request body too (a trial per agent). */
  bodyCacheKey?: boolean;
  /**
   * #260: the reasoning level from the wake kinds of this run, re-read on every request: a run started for a routine kind
   * (`dispatch`) is `off`, and an owner message that joins it raises the next request. `reasoningEffort` is the fixed form.
   */
  reasoningFor?: (kinds: string[]) => string;
  /**
   * True when this run moved something but its handoff is older than the run: one nudge tells the model to write the
   * state it will need next time, so the next run does not spend turns searching for it (2026-12-05).
   */
  handoffStale?: () => boolean;
  /** Called with the cost of every assistant message as it arrives. */
  onCost?: (cost: number) => void;
  /** #308: called with each call's cache numbers (session key, cached/new tokens, previous context, response id). */
  cacheLog?: (r: { t: number; sessionId?: string; provider?: string; model?: string; input: number; cacheRead: number; cacheWrite: number; output: number; prevContext: number; responseId?: string }) => void;
  /** The cost of an assistant message, in USD (the rates of the provider that answered; absent: the provider's own cost). */
  costOf?: (usage: any, at: number, provider?: string, model?: string) => number | undefined;
  /** Checked after every turn: a reason ends the run with status "limit". */
  halt?: () => string | undefined;
  transcriptPath: string;
  streamFn?: StreamFn;
  /** Instructions still without a task, to be checked before the run may end. */
  untasked?: () => string[];
  /**
   * The answer guarantee. `sends` counts the messages sent to the owner's room; an owner event is answered when
   * that count rose after the event reached the model's context. `fallback` posts a plain sentence through Matrix
   * itself. Without it, items are handled after any successful assistant message (subagents, which have no owner).
   */
  answers?: { sends: () => number; fallback: (item: InboundItem, text: string) => Promise<void> };
  /** Called with the items that have been answered; their thread cursor may move. */
  onHandled?: (items: InboundItem[]) => void;
  /** Called after each tool execution: the run's own count, which the promise guard reads (a promise after zero tools). */
  onTool?: () => void;
  /** The room to show the typing indicator in while the run works (an ephemeral EDU: no message, no context cost). */
  onTypingRoom?: (roomId: string) => void;
  onOwnerArrived?: () => void;
  signal?: AbortSignal;
  now?: () => number;
}

export interface RunOutcome {
  status: "idle" | "handover" | "error" | "aborted" | "limit";
  toolCalls: number;
  cost: number;
  /** Every model call's tokens, summed: the split a person asks about (fresh input, cached read, output). */
  usage: { input: number; cacheRead: number; output: number; calls: number };
  finalText: string;
  error?: string;
  /** Why a run with status "limit" was stopped. */
  limit?: string;
  /** Items delivered to the run that no successful response answered. */
  unhandled: InboundItem[];
  /** #309: the whole message history after this run (the history it started with, the context and the new messages). */
  messages?: AgentMessage[];
  tools: Array<{ name: string; ok: boolean }>;
}

const userMsg = (text: string, now: number): Message => ({ role: "user", content: text, timestamp: now });

/** Run the agent loop with the program's rules: budget, acknowledgement, steering, hand-over, idle end. */
/** A tool whose call is abandoned (and its signal aborted) after `ms`: the model sees an error result, not a hang. */
export function timed<T extends AgentTool<any>>(tool: T, ms: number): T {
  return {
    ...tool,
    execute: (id: string, params: any, signal?: AbortSignal, onUpdate?: any) => {
      const ctl = new AbortController();
      const relay = () => ctl.abort();
      signal?.addEventListener("abort", relay);
      return withTimeout(Promise.resolve(tool.execute(id, params, ctl.signal, onUpdate)), ms, `tool ${tool.name}`, () => ctl.abort())
        .finally(() => signal?.removeEventListener("abort", relay));
    },
  } as T;
}

export async function executeRun(o: RunOptions): Promise<RunOutcome> {
  const now = o.now ?? Date.now;
  ensureDir(dirname(o.transcriptPath));
  const out: RunOutcome = { status: "idle", toolCalls: 0, cost: 0, usage: { input: 0, cacheRead: 0, output: 0, calls: 0 }, finalText: "", unhandled: [], tools: [] };
  let delivered = [...o.first];
  let calls = 0; // since the last message from the owner
  let toolMs = 0;
  let extra = 0; // calls allowed for the hand-over

  let handover = false;
  let nudges = 0;
  let wrappedUp = false;
  let handoffNudged = false;
  let turns = 0;
  let answerNudged = false;
  const told = new Set<string>();
  const sentAt = new Map<InboundItem, number>(); // owner items -> owner-room sends when they reached the context
  const track = (items: InboundItem[]) => { if (o.answers) for (const i of items) if (needsAnswer(i)) sentAt.set(i, o.answers.sends()); };
  track(delivered);
  let prevContext = 0; // #308: the previous call's prompt tokens, for the cache log
  let exemptUsed = 0; // exempt calls made since the budget ran out
  const exempt = new Set(o.budgetExempt ?? ["matrix_send", "task_update", "task_add", "memory_write"]);

  const emit = (e: AgentEvent) => {
    if (e.type === "message_end" || e.type === "tool_execution_end") appendFileSync(o.transcriptPath, JSON.stringify({ t: now(), ...(e.type === "message_end" ? { message: e.message } : { tool: e.toolName, isError: e.isError, result: e.result }) }) + "\n");
    if (e.type === "message_end" && (e.message as any).role === "assistant") {
      const m = e.message as any;
      // #307: the cost is the answering provider's (its rates and windows); no rates for it: the message's own cost.
      const own = o.costOf && m.usage ? o.costOf(m.usage, now(), m.provider, m.model) : undefined;
      const c = own ?? (m.usage?.cost?.total ?? 0);
      out.cost += c;
      if (m.usage) {
        out.usage.input += m.usage.input ?? 0;
        out.usage.cacheRead += m.usage.cacheRead ?? 0;
        out.usage.output += m.usage.output ?? 0;
        out.usage.calls++;
        // #308 (proposal 4): the cache numbers of this call, with the previous call's context size.
        o.cacheLog?.({
          t: now(), ...(o.sessionId ? { sessionId: o.sessionId } : {}), ...(m.provider ? { provider: m.provider } : {}), ...(m.model ? { model: m.model } : {}),
          input: m.usage.input ?? 0, cacheRead: m.usage.cacheRead ?? 0, cacheWrite: m.usage.cacheWrite ?? 0, output: m.usage.output ?? 0,
          prevContext, ...(m.responseId ? { responseId: m.responseId } : {}),
        });
        prevContext = (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
      }
      turns++;
      if (c) o.onCost?.(c);
      if (m.stopReason === "error" || m.stopReason === "aborted") {
        out.status = m.stopReason === "aborted" ? "aborted" : "error";
        out.error = m.errorMessage;
      } else {
        // Items that need no reply of their own are handled once a response has taken them; owner events
        // wait for their answer (settle).
        const done = delivered.filter((i) => !sentAt.has(i));
        if (done.length) { o.onHandled?.(done); delivered = delivered.filter((i) => sentAt.has(i)); }
      }
      const t = (m.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (t) out.finalText = t;
    }
    if (e.type === "tool_execution_end") { out.tools.push({ name: e.toolName, ok: !e.isError }); o.onTool?.(); settle(); }
  };

  /** Owner events with a send to the owner's room after they reached the context are answered: handled. */
  const settle = () => {
    if (!o.answers) return;
    const sends = o.answers.sends();
    const answered = delivered.filter((i) => sentAt.has(i) && sends > sentAt.get(i)!);
    if (!answered.length) return;
    delivered = delivered.filter((i) => !answered.includes(i));
    for (const i of answered) sentAt.delete(i);
    o.onHandled?.(answered);
  };
  const unanswered = () => delivered.filter((i) => sentAt.has(i));

  /** Tell the owner, in plain words, which events this run could not answer. Returns the items it told about. */
  const fallbackAll = async (reason: string): Promise<InboundItem[]> => {
    const told_: InboundItem[] = [];
    for (const i of unanswered()) {
      if (!i.eventId || told.has(i.eventId)) continue;
      told.add(i.eventId);
      try { await o.answers!.fallback(i, `I could not answer ${i.eventId}: ${reason}`); told_.push(i); } catch { /* the Matrix port is down: nothing more to do */ }
    }
    return told_;
  };

  const drain = (): AgentMessage[] => {
    const items = liveItems(o.inbox.drain());
  for (const i of items) kindsSeen.push(i.kind);
    if (!items.length) return [];
    delivered.push(...items);
    if (items.some(needsAnswer)) answerNudged = false;
    track(items);
    if (items.some(needsAnswer)) { calls = 0; toolMs = 0; exemptUsed = 0; o.onOwnerArrived?.(); }
    return items.map((i) => userMsg(formatItem(i), now()));
  };

  // #260: the kinds this run has seen, for the per-wake reasoning level (a drained owner message raises the next request).
  const kindsSeen: string[] = (o.first ?? []).map((i) => i.kind);
  // and the run's first line records the level, so the effect of a per-wake setting can be measured.
  if (o.reasoningFor) appendFileSync(o.transcriptPath, JSON.stringify({ t: now(), header: `reasoning: ${o.reasoningFor(kindsSeen)}` }) + "\n");
  // #308 (daily report): the wake kinds of this run, so a program-made report can count runs per wake kind without reading
  // the prose of the context.
  appendFileSync(o.transcriptPath, JSON.stringify({ t: now(), header: `wake: ${[...new Set(kindsSeen.filter(Boolean))].join(",") || "none"}` }) + "\n");
  const started: Record<string, number> = {};
  // #309: a continuing session starts from its stored history; the run's own context is appended after it.
  const ctxMessages: AgentMessage[] = [...(o.history ?? [])];
  const segCap = o.maxTurns;
  let segmentCap = segCap;
  let continuationsLeft = o.continueAfterLimit ?? 0;
  let continueNow = false;

  const config = {
    model: o.model,
    // The endpoint's thinking effort, when the configuration names one: "low" keeps some judgement for a fraction of the
    // output tokens of the default, which is what the agents pay most for. pi-ai's transport reads the level from
    // `reasoning` (ThinkingLevel); `reasoningEffort` is kept for a custom stream function that read it before (#213:
    // only reasoningEffort was set, so the default transport ignored it and the agents never thought at all).
    // #260: the level may be "off" (routine dispatch/stall runs). pi-ai reads the level from `reasoning`; "off" maps to the
    // model's thinkingLevelMap.off, which is what actually switches thinking off on the openai format. With `reasoningLevel`
    // the value is a getter, so the agent loop's per-request spread re-evaluates it and a new item can raise the level.
    ...(o.reasoningFor
      ? {
          // The level follows the run's own kinds plus what is waiting in the inbox: an owner message that arrived during a
          // turn raises the request that answers it, without draining the queue here.
          get reasoning() { return o.reasoningFor!([...kindsSeen, ...(o.inbox?.peek?.() ?? []).map((i) => i.kind)]); },
          get reasoningEffort() { const l = o.reasoningFor!([...kindsSeen, ...(o.inbox?.peek?.() ?? []).map((i) => i.kind)]); return l === "off" ? undefined : l; },
        }
      : o.reasoningEffort
        ? { reasoning: o.reasoningEffort, ...(o.reasoningEffort === "off" ? {} : { reasoningEffort: o.reasoningEffort }) }
        : {}),
    // #Command Code 2026-12-23: a chat request without a session id is refused (400 session_id_required). One id per
    // conversation: the thread the run belongs to, so a follow-up in the same thread is served from the same session.
    ...(o.sessionId ? { sessionId: o.sessionId } : {}),
    ...(o.sessionId && o.sessionHeader ? { headers: { [o.sessionHeader]: o.sessionId } } : {}),
    ...(o.sessionId && o.bodyCacheKey ? { onPayload: (p: unknown) => ({ ...(p as Record<string, unknown>), prompt_cache_key: o.sessionId }) } : {}),
    getApiKey: (provider: string) => customApiKey(o.model) ?? getEnvApiKey(provider),
    convertToLlm: (ms: AgentMessage[]) => ms.filter((m: any) => ["user", "assistant", "toolResult"].includes(m.role)) as Message[],
    toolExecution: "sequential" as const,
    getSteeringMessages: async () => drain(),
    shouldStopAfterTurn: ({ message }: { message: AgentMessage }) => {
      if (segmentCap !== undefined && turns >= segmentCap) {
        // #309 (part 5): a run cut at the turn cap continues in place when the agent keeps a session: the history
        // (including this run's look-ups) is already in the context, so it goes on from where it stopped.
        if (continuationsLeft > 0) {
          continuationsLeft--;
          segmentCap = turns + (segCap ?? 0);
          wrappedUp = false;
          continueNow = true;
          return false;
        }
        out.limit = `the run reached its cap of ${o.maxTurns} turns`;
        return true;
      }
      const why = o.halt?.();
      if (why) { out.limit = why; return true; }
      const u = (message as any).usage;
      const window = o.model.contextWindow;
      if (!handover && u && window && u.totalTokens >= o.handoverFraction * window) { handover = true; return true; }
      return false;
    },
    getFollowUpMessages: async (): Promise<AgentMessage[]> => {
      if (handover) return [];
      if (continueNow) {
        continueNow = false;
        return [userMsg("[system]\nYou reached the turn cap for this run and continue from where you stopped: do not repeat what you already read or did; finish the work and answer in one message with what you did and what is still open.", now())];
      }
      // Near the run's cap the model is told to stop reading and answer: a run that spends its last turns on a
      // `task_query` reports nothing and the owner hears "the run reached its cap" instead of an answer (2026-12-05).
      if (segmentCap !== undefined && turns >= segmentCap - 3 && !wrappedUp) {
        wrappedUp = true;
        const left = Math.max(1, segmentCap - turns);
        return [userMsg(`[system]\nYou have ${left} turn${left === 1 ? "" : "s"} left in this run. Stop reading: do the one action that matters now, then answer in one message with what you did and what is still open.`, now())];
      }
      if (handoffNudged === false && turns >= 3 && o.handoffStale?.()) {
        handoffNudged = true;
        return [userMsg(`[system]\nThis run changed something and your handoff.md has not: write it now, one paragraph — what runs, what waits (and until when), what is next — with memory_write, so the next run reads that instead of searching. Then answer.`, now())];
      }
      const missing = o.untasked?.() ?? [];
      if (missing.length && nudges < 2) {
        nudges++;
        return [userMsg(`[system]\nThese owner instructions have no task yet: ${missing.join(", ")}. Record each with task_plan (a plan, a single step, declined with a reason, or answered_only) before you finish.`, now())];
      }
      const open = unanswered();
      if (open.length && out.status === "idle") {
        if (!answerNudged) {
          answerNudged = true;
          return [userMsg(`[system]\nThese messages have not been answered: ${open.map((i) => i.eventId).join(", ")}. Answer each with matrix_send (to the owner room, if you are the superagent) before you finish.`, now())];
        }
        // Still unanswered: the program says so itself and ends the run.
        const sent = await fallbackAll("the model finished without sending a reply");
        delivered = delivered.filter((i) => !sent.includes(i));
        for (const i of sent) sentAt.delete(i);
        if (sent.length) o.onHandled?.(sent);
        return [];
      }
      if (o.idleMs <= 0) return [];
      // Answered everything: wait for the thread. Blocked on the inbox, not on the model.
      await o.inbox.wait(o.idleMs, o.signal);
      return drain();
    },
    beforeToolCall: async ({ toolCall }: { toolCall: { name: string } }) => {
      if (o.requireAck && !o.acked() && toolCall.name !== "matrix_send") {
        calls++; // a refused call still cost a model call
        return { block: true, reason: "Acknowledge the owner first: call matrix_send to the owner room, saying what you are about to do." };
      }
      if (calls >= o.budget.toolCalls + extra || toolMs >= o.budget.toolMs + extra * 10_000) {
        if (!exempt.has(toolCall.name) || exemptUsed >= 10) {
          calls++;
          return { block: true, reason: "Budget for this message is spent. Answer the owner with what you have, or hand the rest to a worker. Do not call more tools." };
        }
        exemptUsed++;
      }
      calls++;
      out.toolCalls++;
      started[toolCall.name] = now();
      return undefined;
    },
    afterToolCall: async ({ toolCall }: { toolCall: { name: string } }) => {
      toolMs += now() - (started[toolCall.name] ?? now());
      return undefined;
    },
  };

  // A run that never ends is not a slow run: a rate-limited endpoint can leave a call pending for ever, and the lane then
  // holds everything behind it (issue #61). The deadline aborts the run and the program says why.
  const deadlineMs = o.runDeadlineMs ?? 20 * 60_000;
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(new Error(`the run exceeded its ${Math.round(deadlineMs / 60_000)} minute deadline`)), deadlineMs);
  deadlineTimer.unref?.();
  const signal = o.signal ? AbortSignal.any([o.signal, deadline.signal]) : deadline.signal;

  const loop = async (prompts: AgentMessage[]) => {
    const msgs = await runAgentLoop(prompts, { systemPrompt: o.systemPrompt, messages: ctxMessages, tools: o.tools.map((t) => timed(t, o.toolTimeoutMs ?? 120_000)) }, config as any, emit, signal, o.streamFn);
    ctxMessages.push(...msgs);
  };

  try {
    await loop([userMsg(`${o.context}\n\n${o.first.map(formatItem).join("\n\n")}`, now())]);
    if (out.limit && out.status === "idle") out.status = "limit";
    if (handover && out.status === "idle") {
      extra = 8;
      await loop([userMsg("[system]\nYour context is large. Answer what is pending with matrix_send, write a summary of this thread with memory_write kind=thread_summary (what was asked, decided, done, and what waits), then stop.", now())].concat(drain()));
      out.status = "handover";
    }
  } catch (e) {
    out.status = "error";
    out.error = (e as Error).message;
  }
  settle();
  // Whatever way the run ended, an owner event without an answer gets one sentence. A shutdown is not an end:
  // the event is read again after the restart. After an error the items stay unhandled (the caller fails them).
  if (o.answers && out.status !== "aborted" && unanswered().length) {
    const reason = out.status === "error" ? `the run failed (${out.error ?? "unknown error"})` : out.status === "limit" ? `${out.limit}` : "the run ended without a reply";
    const sent = await fallbackAll(reason);
    if (out.status !== "error" && sent.length) {
      delivered = delivered.filter((i) => !sent.includes(i));
      o.onHandled?.(sent);
    }
  }
  clearTimeout(deadlineTimer);
  out.unhandled = delivered;
  out.messages = ctxMessages;
  return out;
}
