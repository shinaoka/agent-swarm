import { homedir } from "node:os";
import { join } from "node:path";
import { Agentd } from "./agentd.js";
import { DispatchAudit } from "./audit.js";
import { loadDispatch } from "./config.js";
import { Dispatcher } from "./dispatcher.js";
import { OwnerClient } from "./koushi-owner.js";
import { declareProcess } from "./process.js";
import { DispatcherServer } from "./server.js";
import { Approvals, WorkerBook } from "./state.js";

export const defaultDispatcherState = (home = homedir()) => join(home, ".local", "state", "agent-swarm", "dispatcher");

/** `superagent --dispatcher --config <dir> [--state <dir>] [--approve kind:name | --check]`. */
export async function dispatcherMain(o: { configDir: string; stateDir?: string; approve?: string; check?: boolean; file?: string }): Promise<void> {
  declareProcess("dispatcher");
  const stateDir = o.stateDir ?? defaultDispatcherState();
  const file = o.file ?? join(o.configDir, "dispatch.toml");
  const cfg = loadDispatch(file);   // a broken file stops the program here
  if (o.approve) {
    const [kind, name, ...rest] = o.approve.split(":");
    if (!kind || !name || rest.length) throw new Error("--approve takes kind:name, for example advisor:koushi");
    if (!cfg.kinds[kind]) throw new Error(`--approve: unknown kind ${kind}`);
    console.log(new Approvals(stateDir).issue(kind, name));
    console.error(`approval for ${kind} ${name}, valid 24 hours, once: give the token above to the superagent in Matrix.`);
    return;
  }
  if (o.check) {
    console.log(`dispatch.toml ok: callers ${Object.keys(cfg.callers).join(", ")}; kinds ${Object.keys(cfg.kinds).join(", ")}; machines ${Object.keys(cfg.machines).join(", ")}`);
    return;
  }
  const d = new Dispatcher({ cfg, owner: new OwnerClient({ ownerDir: cfg.koushiOwnerDir }), agentd: new Agentd({ machines: cfg.machines }), book: new WorkerBook(stateDir), approvals: new Approvals(stateDir) });
  const server = new DispatcherServer({ dir: stateDir, callers: Object.keys(cfg.callers), handler: d.handle, audit: new DispatchAudit(join(stateDir, "dispatch.jsonl")) });
  await server.start();
  const swept = await d.recover();
  if (swept.length) console.error(`[dispatcher] revoked ${swept.length} profile(s) no worker owned`);
  console.error(`[dispatcher] listening on ${join(stateDir, "dispatcher.sock")}; callers' secrets in ${join(stateDir, "callers")}`);
  const quit = async () => { await server.stop(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}
