import { appendFileSync } from "node:fs";
import { AgentEvent, AgentMessage, AgentTool, StreamFn, runAgentLoop } from "@mariozechner/pi-agent-core";
import { Message, Model, getEnvApiKey } from "@mariozechner/pi-ai";
import { customApiKey } from "./model.js";
import { Inbox, ensureDir } from "./util.js";
import { dirname } from "node:path";

/** One thing that reached a lane: a message, a gate's diff, a result, a ready step, a stall report. */
export interface InboundItem {
  kind: "owner" | "other" | "gate" | "subagent_result" | "step_ready" | "stall" | "digest" | "system";
  text: string;
  eventId?: string;
  senderId?: string;
  /** The thread the message belongs to; its cursor moves when the message is handled. */
  thread?: string;
}

export function formatItem(i: InboundItem): string {
  const who = i.kind === "owner" ? `owner, event ${i.eventId}` : i.kind === "other" ? `${i.senderId}, event ${i.eventId}` : i.kind;
  return `[${who}]\n${i.text}`;
}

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
  handoverFraction: number;
  /** Hard cap on assistant turns in this run; the run ends with status "limit". */
  maxTurns?: number;
  /** Called with the cost of every assistant message as it arrives. */
  onCost?: (cost: number) => void;
  /** Checked after every turn: a reason ends the run with status "limit". */
  halt?: () => string | undefined;
  transcriptPath: string;
  streamFn?: StreamFn;
  /** Instructions still without a task, to be checked before the run may end. */
  untasked?: () => string[];
  onHandled?: (items: InboundItem[]) => void;
  onOwnerArrived?: () => void;
  signal?: AbortSignal;
  now?: () => number;
}

export interface RunOutcome {
  status: "idle" | "handover" | "error" | "aborted" | "limit";
  toolCalls: number;
  cost: number;
  finalText: string;
  error?: string;
  /** Why a run with status "limit" was stopped. */
  limit?: string;
  /** Items delivered to the run that no successful response answered. */
  unhandled: InboundItem[];
  tools: Array<{ name: string; ok: boolean }>;
}

const userMsg = (text: string, now: number): Message => ({ role: "user", content: text, timestamp: now });

/** Run the agent loop with the program's rules: budget, acknowledgement, steering, hand-over, idle end. */
export async function executeRun(o: RunOptions): Promise<RunOutcome> {
  const now = o.now ?? Date.now;
  ensureDir(dirname(o.transcriptPath));
  const out: RunOutcome = { status: "idle", toolCalls: 0, cost: 0, finalText: "", unhandled: [], tools: [] };
  let delivered = [...o.first];
  let calls = 0; // since the last message from the owner
  let toolMs = 0;
  let extra = 0; // calls allowed for the hand-over
  let handover = false;
  let nudges = 0;
  let turns = 0;
  let exemptUsed = 0; // exempt calls made since the budget ran out
  const exempt = new Set(o.budgetExempt ?? ["matrix_send", "task_update", "task_add", "memory_write"]);

  const emit = (e: AgentEvent) => {
    if (e.type === "message_end" || e.type === "tool_execution_end") appendFileSync(o.transcriptPath, JSON.stringify({ t: now(), ...(e.type === "message_end" ? { message: e.message } : { tool: e.toolName, isError: e.isError, result: e.result }) }) + "\n");
    if (e.type === "message_end" && (e.message as any).role === "assistant") {
      const m = e.message as any;
      const c = m.usage?.cost?.total ?? 0;
      out.cost += c;
      turns++;
      if (c) o.onCost?.(c);
      if (m.stopReason === "error" || m.stopReason === "aborted") {
        out.status = m.stopReason === "aborted" ? "aborted" : "error";
        out.error = m.errorMessage;
      } else {
        // The messages this response answered are handled: the thread cursor may move.
        o.onHandled?.(delivered);
        delivered = [];
      }
      const t = (m.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (t) out.finalText = t;
    }
    if (e.type === "tool_execution_end") out.tools.push({ name: e.toolName, ok: !e.isError });
  };

  const drain = (): AgentMessage[] => {
    const items = o.inbox.drain();
    if (!items.length) return [];
    delivered.push(...items);
    if (items.some((i) => i.kind === "owner")) { calls = 0; toolMs = 0; exemptUsed = 0; o.onOwnerArrived?.(); }
    return items.map((i) => userMsg(formatItem(i), now()));
  };

  const started: Record<string, number> = {};
  const ctxMessages: AgentMessage[] = [];

  const config = {
    model: o.model,
    getApiKey: (provider: string) => customApiKey(o.model) ?? getEnvApiKey(provider),
    convertToLlm: (ms: AgentMessage[]) => ms.filter((m: any) => ["user", "assistant", "toolResult"].includes(m.role)) as Message[],
    toolExecution: "sequential" as const,
    getSteeringMessages: async () => drain(),
    shouldStopAfterTurn: ({ message }: { message: AgentMessage }) => {
      if (o.maxTurns !== undefined && turns >= o.maxTurns) { out.limit = `the run reached its cap of ${o.maxTurns} turns`; return true; }
      const why = o.halt?.();
      if (why) { out.limit = why; return true; }
      const u = (message as any).usage;
      const window = o.model.contextWindow;
      if (!handover && u && window && u.totalTokens >= o.handoverFraction * window) { handover = true; return true; }
      return false;
    },
    getFollowUpMessages: async (): Promise<AgentMessage[]> => {
      if (handover) return [];
      const missing = o.untasked?.() ?? [];
      if (missing.length && nudges < 2) {
        nudges++;
        return [userMsg(`[system]\nThese owner instructions have no task yet: ${missing.join(", ")}. Record each with task_plan (a plan, a single step, declined with a reason, or answered_only) before you finish.`, now())];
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

  const loop = async (prompts: AgentMessage[]) => {
    const msgs = await runAgentLoop(prompts, { systemPrompt: o.systemPrompt, messages: ctxMessages, tools: o.tools }, config as any, emit, o.signal, o.streamFn);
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
  out.unhandled = delivered;
  return out;
}
