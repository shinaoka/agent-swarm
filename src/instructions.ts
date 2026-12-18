import { Ledger } from "./ledger/ledger.js";
import { Memory } from "./memory.js";

/** How old an owner instruction must be before the context flags it as stale and a relay of it is checked (#187). */
export const DEFAULT_INSTRUCTION_STALE_HOURS = 24;

/**
 * Resolve the instruction lines whose work is over (#187): an instruction that had plans, and whose every step in every plan
 * made from it is done or dropped, is no longer open. The record says which plans finished it; the context and the tools
 * then stop listing it. An instruction with no plan yet is left to the model (and the stale flag shows its age).
 */
export function resolveInstructions(memory: Memory, ledger: Pick<Ledger, "plans" | "steps">, now: Date): number {
  let resolved = 0;
  const plans = ledger.plans();
  for (const i of memory.instructions()) {
    if (i.status !== "planned" && i.status !== "open") continue;
    const mine = plans.filter((p) => p.instruction === i.event_id);
    if (!mine.length) continue;
    const open = mine.some((p) => ledger.steps({ plan: p.id }).some((s) => s.state !== "done" && s.state !== "dropped"));
    if (open) continue;
    memory.appendJsonl("instructions.jsonl", {
      event_id: i.event_id, status: "resolved", time: now.toISOString(),
      note: `all steps of ${mine.map((p) => p.id).join(", ")} are done or dropped`,
    });
    resolved++;
  }
  return resolved;
}

/** The instruction's original time and age, and whether it is older than the stale threshold (#187). */
export function instructionAge(i: { asked?: string; time: string }, now: Date, staleHours: number): { askedMs: number; hours: number; stale: boolean } {
  const askedMs = Date.parse(i.asked ?? i.time);
  const hours = Number.isFinite(askedMs) ? Math.max(0, (now.getTime() - askedMs) / 3_600_000) : 0;
  return { askedMs, hours, stale: hours >= staleHours };
}
