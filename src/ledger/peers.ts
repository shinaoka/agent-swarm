import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LedgerView, openLedgerView } from "./ledger.js";

/** Where a lead's memory lives unless `--memory` says otherwise: `<project>-lead-<name>`, next to the configuration. */
export const leadMemoryDir = (configDir: string, project: string, id: string): string => join(dirname(resolve(configDir)), `${project}-lead-${id}`);

/**
 * The superagent's view of the leads' ledgers: one read-only `LedgerView` per lead whose ledger exists. Nothing
 * here can write: a `LedgerView` has no write method, and no lead's directory is ever opened as a `Ledger`.
 * `dirs` overrides the convention for a lead started with `--memory`.
 */
export function leadLedgers(configDir: string, project: string, dirs: Record<string, string> = {}, superagentMemory?: string, self?: string): () => LedgerView[] {
  const views = new Map<string, LedgerView>();
  return () => {
    const dir = join(configDir, "leads");
    const ids = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".toml")).map((f) => f.slice(0, -5)).sort() : [];
    const out: LedgerView[] = [];
    for (const id of ids) {
      if (self && `lead:${id}` === self) continue; // the reading ledger itself is not its own peer
      let v = views.get(id);
      if (!v) {
        // Where a lead's memory actually is, in the order that covers the deployments seen so far: an explicit mapping,
        // then next to the superagent's own memory directory (`~/swarm/memory/lead-<id>`, this deployment), then the
        // configuration-relative convention. The first that holds a ledger wins.
        const candidates = [
          dirs[id],
          superagentMemory ? join(dirname(resolve(superagentMemory)), `lead-${id}`) : undefined,
          leadMemoryDir(configDir, project, id),
        ].filter((x): x is string => typeof x === "string");
        const root = candidates.find((c) => existsSync(join(c, "tasks", "events.jsonl")));
        if (!root) continue;
        if (!existsSync(join(root, "tasks", "events.jsonl"))) continue;
        v = openLedgerView(root, `lead:${id}`);
        views.set(id, v);
      }
      out.push(v);
    }
    return out;
  };
}
