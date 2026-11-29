#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { Daemon } from "./daemon.js";
import { stubWorkers } from "./tools/index.js";
import { declareProcess } from "./dispatcher/process.js";
import { DispatcherClient } from "./dispatcher/client.js";
import { KoushiCli } from "./matrix/koushi.js";
import { ConsoleMatrix } from "./matrix/console.js";
import { Memory } from "./memory.js";
import { AdvisorDaemon, advisorMemoryDir, advisorStateDir, assertOwnMemory } from "./advisor.js";
import { loadAdvisor } from "./config.js";
import { dirname, resolve } from "node:path";

const USAGE = `superagent --config <dir> --memory <dir> [--state <dir>] [--matrix koushi|console] [--check] [--reindex]

  --config   project configuration directory (private git repository)
  --memory   memory directory (local git repository, no remote)
  --state    scratch, cursors, scheduler bookkeeping (default ~/.local/state/agent-swarm/<project>)
  --matrix   koushi (default): the Koushi command-line client; console: type messages on the terminal
  --check    load the configuration, print what was found, exit
  --reindex  rebuild the memory's full-text index, exit
  --role     superagent (default) or advisor
  --advisor  with --role advisor: the advisor to run, the file name of advisors/<name>.toml in --config
             --memory is then optional (default <project>-advisor-<name> next to --config); it may not be the superagent's
  --superagent-memory  with --role advisor: the superagent's memory, so the advisor can refuse to start on it
  --workers-stub  register the worker_* tools as stubs (they only report that workers do not exist yet)
  --dispatcher-dir  register the worker_* tools against the dispatcher whose state directory this is (its socket and
             callers/superagent.secret); a request it refuses comes back as the tool's error, with its reason

  superagent --dispatcher --config <dir> [--state <dir>] [--check | --approve <kind:name>]
             run the dispatcher instead: the only process that holds the agentd keys and the Koushi owner credential.
             Reads <config>/dispatch.toml; --state default ~/.local/state/agent-swarm/dispatcher;
             --approve prints a one-use token for a kind that needs the owner's approval`;

async function main() {
  const { values: v } = parseArgs({
    options: {
      config: { type: "string" }, memory: { type: "string" }, state: { type: "string" }, matrix: { type: "string", default: "koushi" },
      role: { type: "string", default: "superagent" }, advisor: { type: "string" }, "superagent-memory": { type: "string" },
      dispatcher: { type: "boolean" }, approve: { type: "string" }, "dispatcher-dir": { type: "string" },
      check: { type: "boolean" }, reindex: { type: "boolean" }, "workers-stub": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (v.dispatcher) {
    if (!v.config) { console.log(USAGE); process.exit(2); }
    const { dispatcherMain } = await import("./dispatcher/main.js");   // only this branch loads the code that holds the keys
    return dispatcherMain({ configDir: v.config, stateDir: v.state, approve: v.approve, check: v.check });
  }
  if (v.approve) throw new Error("--approve belongs to --dispatcher");
  declareProcess("superagent");
  if (v["dispatcher-dir"] && v["workers-stub"]) throw new Error("--dispatcher-dir and --workers-stub are alternatives");
  if (v.role !== "superagent" && v.role !== "advisor") throw new Error(`--role must be superagent or advisor, not ${v.role}`);
  const advisorMode = v.role === "advisor";
  if (advisorMode && !v.advisor) throw new Error("--role advisor needs --advisor <name>");
  if (!advisorMode && (v.advisor || v["superagent-memory"])) throw new Error("--advisor and --superagent-memory belong to --role advisor");
  if (v.help || !v.config || (!v.memory && !advisorMode)) {
    console.log(USAGE);
    process.exit(v.help ? 0 : 2);
  }
  const cfg = loadConfig(v.config);
  if (advisorMode) return advisorMain(v as any, cfg);
  if (!v.memory) throw new Error("--memory is required");
  if (v.check) {
    console.log(`project ${cfg.project.name}; model ${cfg.project.model}; rules ${cfg.rulesHash}`);
    console.log(`schedules: ${cfg.schedules.map((s) => `${s.id} (${s.schedule})`).join(", ") || "none"}`);
    console.log(`subagent roles: ${Object.keys(cfg.subagents).join(", ") || "none"}`);
    return;
  }
  if (v.reindex) {
    const m = new Memory(v.memory);
    m.init();
    console.log(`indexed ${m.reindex()} files`);
    return;
  }
  const stateDir = v.state ?? join(homedir(), ".local", "state", "agent-swarm", cfg.project.name);
  const m = cfg.project.matrix;
  const matrix = v.matrix === "console"
    ? new ConsoleMatrix({ roomId: m.ownerRoom, ownerId: m.ownerId })
    : new KoushiCli({ command: m.command, accountId: m.accountId });
  const d = new Daemon({ configDir: v.config, memoryDir: v.memory, stateDir, matrix, workers: v["workers-stub"] ? stubWorkers : v["dispatcher-dir"] ? new DispatcherClient({ dir: v["dispatcher-dir"] }) : undefined, ghTimeoutMs: process.env.SUPERAGENT_GH_TIMEOUT_S ? Number(process.env.SUPERAGENT_GH_TIMEOUT_S) * 1000 : undefined });
  const quit = async () => { await d.stop(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  await d.start();
}

async function advisorMain(v: { config: string; memory?: string; state?: string; matrix?: string; advisor: string; check?: boolean; reindex?: boolean; "superagent-memory"?: string }, cfg: ReturnType<typeof loadConfig>) {
  const adv = loadAdvisor(v.config, v.advisor, cfg.project);
  const memoryDir = v.memory ?? advisorMemoryDir(v.config, cfg.project.name, v.advisor);
  const superagentMemory = v["superagent-memory"] ? [v["superagent-memory"]] : [];
  if (v.check) {
    assertOwnMemory(memoryDir, [...superagentMemory, resolve(dirname(resolve(v.config)), `${cfg.project.name}-memory`)]);
    console.log(`project ${cfg.project.name}; advisor ${adv.name} (${adv.id}); model ${adv.model}; area: ${adv.area}`);
    console.log(`repositories: ${adv.repos.join(", ") || "none"}; askers besides the owner: ${adv.askers.join(", ") || "none"}`);
    console.log(`memory ${memoryDir}`);
    return;
  }
  if (v.reindex) {
    assertOwnMemory(memoryDir, superagentMemory);
    const m = new Memory(memoryDir);
    m.init({ ledger: false });
    console.log(`indexed ${m.reindex()} files`);
    return;
  }
  const m = cfg.project.matrix;
  const matrix = v.matrix === "console"
    ? new ConsoleMatrix({ roomId: m.ownerRoom, ownerId: m.ownerId })
    : new KoushiCli({ command: m.command, accountId: m.accountId });
  const d = new AdvisorDaemon({
    configDir: v.config, advisor: v.advisor, memoryDir, superagentMemory, matrix,
    stateDir: v.state ?? advisorStateDir(homedir(), cfg.project.name, v.advisor),
    ghTimeoutMs: process.env.SUPERAGENT_GH_TIMEOUT_S ? Number(process.env.SUPERAGENT_GH_TIMEOUT_S) * 1000 : undefined,
  });
  const quit = async () => { await d.stop(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  await d.start();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
