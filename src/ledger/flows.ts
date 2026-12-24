import type { Ledger } from "./ledger.js";
import type { LedgerView } from "./ledger.js";

/**
 * #262: the chain a wait would join. A wait is an edge from `me/step` to `agent/step`; following each step's own `on_step`
 * (and the `after` edges inside one ledger) shows whether the new edge closes a circle. A circle never moves — two leads
 * waiting for each other — so it is refused at the store and reported to the superagent.
 */
export function cycleThrough(_view: LedgerView | undefined, me: Ledger, meAgent: string, meStep: string, toAgent: string, toStep: string): string | undefined {
  const peers = (me as unknown as { peers?: () => LedgerView[] }).peers?.() ?? [];
  const scopeOf = (agent: string) => (agent.startsWith("lead:") ? agent : `lead:${agent}`);
  const label = (agent: string, step: string) => `${agent.replace(/^lead:/, "")}/${step}`;
  const visited = new Set<string>();
  const walk = (agent: string, stepId: string, path: string[]): string[] | undefined => {
    const key = `${scopeOf(agent)}/${stepId}`;
    if (key === `${scopeOf(meAgent)}/${meStep}`) return [...path, label(agent, stepId)];
    if (visited.has(key)) return undefined;
    visited.add(key);
    const ledger = scopeOf(agent) === scopeOf(meAgent) ? me : peers.find((p) => p.scope === scopeOf(agent));
    const s = ledger?.step(stepId);
    if (!s) return undefined;
    const next: Array<{ agent: string; step: string }> = [];
    if (s.waiting?.on_step) next.push(s.waiting.on_step);
    for (const a of s.after ?? []) next.push({ agent: scopeOf(meAgent), step: a });
    for (const n of next) {
      const hit = walk(n.agent, n.step, [...path, label(agent, stepId)]);
      if (hit) return hit;
    }
    return undefined;
  };
  // The edge being stored, plus whatever the target waits for.
  const hit = walk(toAgent, toStep, [label(meAgent, meStep)]);
  return hit ? hit.join(" → ") : undefined;
}
