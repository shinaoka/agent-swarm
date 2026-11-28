import { Memory } from "../memory.js";
import { Ledger } from "./ledger.js";
import { StallItem } from "./stall.js";

/**
 * What the morning post is made of: what changed since the last digest, what is stalled,
 * what needs the owner. `null` when there is nothing to say.
 */
export function buildDigest(ledger: Ledger, memory: Memory, stalled: StallItem[]): string | null {
  const events = ledger.events(ledger.lastDigestSeq());
  const changed = events.filter((e) => e.type === "state_changed").map((e: any) => {
    const s = ledger.step(e.step);
    return `- ${e.step} ${s?.title ?? ""}: now ${e.to}${e.reason ? ` (${e.reason})` : ""} [by ${e.actor}]`;
  });
  const asks = ledger.steps({ state: "needs_owner" }).map((s) => `- ${s.id} ${s.title}: ${s.question}`);
  for (const p of ledger.plans()) if (p.needs_owner) asks.push(`- plan ${p.id} ${p.title}: ${p.needs_owner}`);
  const untasked = memory.instructions().filter((i) => i.status === "open");
  const parts: string[] = [];
  if (changed.length) parts.push(`Changed since the last digest:\n${changed.join("\n")}`);
  if (stalled.length) parts.push(`Stalled:\n${stalled.map((s) => `- ${s.detail}`).join("\n")}`);
  if (asks.length) parts.push(`Needs the owner:\n${asks.join("\n")}`);
  if (untasked.length) parts.push(`Instructions without a task:\n${untasked.map((i) => `- ${i.body.slice(0, 120)}`).join("\n")}`);
  return parts.length ? parts.join("\n\n") : null;
}
