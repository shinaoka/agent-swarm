import { issueRefs } from "./issue-duplicate.js";
import type { Ledger } from "./ledger/ledger.js";
import type { Step } from "./ledger/types.js";
import type { Memory } from "./memory.js";

/**
 * A replacing owner instruction (#216: koushi-matrix#2531). The owner first asked for a measurement, then replaced that
 * instruction ("直前の #2531 の指示を置き換えます … 計測はしないでください"); the lead closed the replacement as "carried by an
 * existing step", and the measurement planned from the replaced instruction ran anyway. A new instruction that
 * supersedes an earlier one now records the link, withdraws the open steps planned from the earlier instruction (unless
 * the new one names the step as kept), and the tools refuse to close the replacement while such a step is open or to
 * request a worker for a superseded step.
 */
export interface InstructionLike {
  event_id: string;
  time?: string;
  thread?: string;
  body?: string;
  status?: string;
  /** The event id of the instruction this one replaces (#216), recorded when it arrives. */
  supersedes?: string;
  /** The event id of the instruction that replaced this one (#216). */
  superseded_by?: string;
}

/** Replacement wording: 置き換え / 訂正 / 差し替え / "replaces" / "instead of" / "correction to". */
const REPLACE = /置き換|置きかえ|置換|訂正|差し替え|差替え|書き換え|supersed|replac|instead of|correction to|correcting/i;
/** Prohibition wording: しないで / やめ / 中止 / 不要 / 取り消し / "do not" / "stop" / "cancel". */
const PROHIBIT = /しないで|しないこと|しなくて|やめ|中止|不要|取り消|取消|取り下げ|撤回|キャンセル|cancel|\bdo not\b|\bdon't\b|\bstop\b|no longer|not needed/i;

/** The instruction a new owner message replaces, if any: replacement wording and a reply to it, its subject, or its id. */
export function detectSuperseded(newInstr: InstructionLike, prior: InstructionLike[]): { superseded: InstructionLike; why: string } | undefined {
  const body = String(newInstr.body ?? "");
  const replace = REPLACE.test(body);
  const prohibit = PROHIBIT.test(body);
  if (!replace && !prohibit) return undefined;
  const refs = issueRefs(body);
  const when = (i: InstructionLike) => (i.time ? Date.parse(i.time) : 0);
  const candidates = prior
    .filter((i) => i.event_id !== newInstr.event_id && !i.superseded_by && i.status !== "closed" && i.status !== "declined")
    .filter((i) => !newInstr.time || !i.time || when(i) < when(newInstr))
    .sort((a, b) => when(b) - when(a));
  for (const a of candidates) {
    const sameThread = !!newInstr.thread && (newInstr.thread === a.event_id || (!!a.thread && newInstr.thread === a.thread));
    const shared = [...refs].filter((n) => issueRefs(a.body ?? "").has(n));
    const named = body.includes(a.event_id);
    if (replace && (sameThread || shared.length || named)) {
      const why = [sameThread ? "a reply in its thread" : "", named ? `names ${a.event_id}` : "", shared.length ? `same subject ${shared.map((n) => `#${n}`).join(", ")}` : ""].filter(Boolean).join(", ");
      return { superseded: a, why };
    }
    if (prohibit && sameThread) return { superseded: a, why: "a prohibition in the reply to it" };
  }
  return undefined;
}

/** The owner instruction a step was planned from: its own, else its plan's. */
export function instructionOfStep(ledger: Ledger, step: Step): string | undefined {
  return step.instruction ?? ledger.plan(step.plan)?.instruction;
}

/**
 * Record that `instruction` replaces an earlier owner instruction, and withdraw (drop) every open step planned from the
 * earlier one — unless the new message names the step as kept. Returns what was superseded and dropped.
 */
export function applySupersedingInstruction(o: {
  memory: Memory;
  ledger: Ledger;
  instruction: InstructionLike;
  actor: string;
}): { superseded?: string; dropped: string[] } {
  const hit = detectSuperseded(o.instruction, o.memory.instructions() as InstructionLike[]);
  if (!hit) return { dropped: [] };
  const A = hit.superseded.event_id;
  const B = o.instruction.event_id;
  const when = o.instruction.time ?? new Date().toISOString();
  const kept = (id: string) => new RegExp(`(^|[^\\w.])${id.replace(/\./g, "\\.")}($|[^\\w])`).test(o.instruction.body ?? "");
  o.memory.appendJsonl("instructions.jsonl", { event_id: B, supersedes: A, time: when });
  o.memory.appendJsonl("instructions.jsonl", { event_id: A, superseded_by: B, status: "closed", note: `superseded by ${B}`, time: when });
  const dropped: string[] = [];
  for (const s of o.ledger.steps()) {
    if (s.state === "done" || s.state === "dropped") continue;
    if (instructionOfStep(o.ledger, s) !== A) continue;
    if (kept(s.id)) continue;
    o.ledger.setState(s.id, "dropped", { actor: o.actor, reason: `superseded by owner instruction ${B}: ${String(o.instruction.body ?? "").replace(/\\s+/g, " ").slice(0, 160)}` });
    dropped.push(s.id);
  }
  return { superseded: A, dropped };
}
