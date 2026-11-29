#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import { Daemon } from "./daemon.js";
import { stubWorkers } from "./tools/index.js";
import { KoushiCli } from "./matrix/koushi.js";
import { ConsoleMatrix } from "./matrix/console.js";
import { Memory } from "./memory.js";

const USAGE = `superagent --config <dir> --memory <dir> [--state <dir>] [--matrix koushi|console] [--check] [--reindex]

  --config   project configuration directory (private git repository)
  --memory   memory directory (local git repository, no remote)
  --state    scratch, cursors, scheduler bookkeeping (default ~/.local/state/agent-swarm/<project>)
  --matrix   koushi (default): the Koushi command-line client; console: type messages on the terminal
  --check    load the configuration, print what was found, exit
  --reindex  rebuild the memory's full-text index, exit
  --workers-stub  register the worker_* tools as stubs (they only report that workers do not exist yet)`;

async function main() {
  const { values: v } = parseArgs({
    options: {
      config: { type: "string" }, memory: { type: "string" }, state: { type: "string" }, matrix: { type: "string", default: "koushi" },
      check: { type: "boolean" }, reindex: { type: "boolean" }, "workers-stub": { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (v.help || !v.config || !v.memory) {
    console.log(USAGE);
    process.exit(v.help ? 0 : 2);
  }
  const cfg = loadConfig(v.config);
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
  const d = new Daemon({ configDir: v.config, memoryDir: v.memory, stateDir, matrix, workers: v["workers-stub"] ? stubWorkers : undefined, ghTimeoutMs: process.env.SUPERAGENT_GH_TIMEOUT_S ? Number(process.env.SUPERAGENT_GH_TIMEOUT_S) * 1000 : undefined });
  const quit = async () => { await d.stop(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  await d.start();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
