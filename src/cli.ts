#!/usr/bin/env node
import { parseArgs } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig, leadBudgetProblems, scheduleProblems } from "./config.js";
import { Daemon } from "./daemon.js";
import { stubWorkers } from "./tools/index.js";
import { declareProcess } from "./dispatcher/process.js";
import { DispatcherClient } from "./dispatcher/client.js";
import { makeMatrix } from "./matrix/factory.js";
import { Memory } from "./memory.js";
import { LeadDaemon, assertOwnMemory, claimMemory, leadMemoryDir, leadStateDir } from "./lead.js";
import { loadLead } from "./config.js";
import { dirname, resolve } from "node:path";

const USAGE = `superagent --config <dir> --memory <dir> [--state <dir>] [--matrix koushi|appservice|console] [--check] [--reindex]

  --config   project configuration directory (private git repository)
  --memory   memory directory (local git repository, no remote)
  --state    scratch, cursors, scheduler bookkeeping (default ~/.local/state/agent-swarm/<project>)
  --project-state  the project's state directory, shared by the superagent and every lead: where each publishes its spend,
             so [budget] project_daily_cost can add it up (default ~/.local/state/agent-swarm/<project>)
  --matrix   koushi: the Koushi command-line client; appservice: the project's own homeserver pushes to this program;
             console: type messages on the terminal. Default: matrix.backend of project.toml (koushi)
  --check    load the configuration, print what was found, exit
  --reindex  rebuild the memory's full-text index, exit
  --role     superagent (default) or lead
  --lead     with --role lead: the lead to run, the file name of leads/<name>.toml in --config
             --memory is then optional (default <project>-lead-<name> next to --config); it may not be the superagent's
  --superagent-memory  with --role lead: the superagent's memory, so the lead can refuse to start on it
  --workers-stub  register the worker_* tools as stubs (they only report that workers do not exist yet)
  --dispatcher-dir  register the worker_* tools against the dispatcher whose state directory this is (its socket and
             callers/superagent.secret); a request it refuses comes back as the tool's error, with its reason.
             With --role lead: the lead's program asks it (caller lead-<name>, needs [caller.lead-<name>] with no may_start and a [lead.<name>])
             which of its workers still run, so a dead worker passes the ball back to the lead

  superagent --dispatcher --config <dir> [--state <dir>] [--check | --approve <kind:slot>]
             run the dispatcher instead: the only process that holds the agentd keys and the Koushi owner credential.
             Reads <config>/dispatch.toml; --state default ~/.local/state/agent-swarm/dispatcher;
             --approve prints a one-use token for a kind that needs the owner's approval`;

async function main() {
  const { values: v } = parseArgs({
    options: {
      config: { type: "string" }, memory: { type: "string" }, state: { type: "string" }, "project-state": { type: "string" }, matrix: { type: "string" },
      role: { type: "string", default: "superagent" }, lead: { type: "string" }, "superagent-memory": { type: "string" },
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
  if (v.role === "advisor") throw new Error("--role advisor is gone: the advisor became the lead. Use --role lead --lead <name> with leads/<name>.toml");
  if (v.role !== "superagent" && v.role !== "lead") throw new Error(`--role must be superagent or lead, not ${v.role}`);
  const leadMode = v.role === "lead";
  if (leadMode && !v.lead) throw new Error("--role lead needs --lead <name>");
  if (!leadMode && (v.lead || v["superagent-memory"])) throw new Error("--lead and --superagent-memory belong to --role lead");
  if (v.help || !v.config || (!v.memory && !leadMode)) {
    console.log(USAGE);
    process.exit(v.help ? 0 : 2);
  }
  const cfg = loadConfig(v.config);
  if (leadMode) return leadMain(v as any, cfg);
  if (!v.memory) throw new Error("--memory is required");
  const budgetProblems = leadBudgetProblems(v.config, cfg.project);
  if (v.check) {
    console.log(`project ${cfg.project.name}; model ${cfg.project.model}; rules ${cfg.rulesHash}`);
    console.log(`schedules: ${cfg.schedules.map((s) => `${s.id} (${s.schedule}, owner ${s.owner}${s.subagent ? `, subagent ${s.subagent}` : ""})`).join(", ") || "none"}`);
    console.log(`subagent roles: ${Object.keys(cfg.subagents).join(", ") || "none"}`);
    const problems = [...budgetProblems, ...scheduleProblems(cfg)];
    if (problems.length) throw new Error(problems.join("\n"));
    return;
  }
  for (const p of budgetProblems) console.error(`[superagent] ERROR ${p}`);
  if (v.reindex) {
    const m = new Memory(v.memory);
    m.init();
    console.log(`indexed ${m.reindex()} files`);
    return;
  }
  const stateDir = v.state ?? join(homedir(), ".local", "state", "agent-swarm", cfg.project.name);
  const matrix = makeMatrix({ project: cfg.project, stateDir, override: v.matrix });
  await matrix.start?.();
  const d = new Daemon({ configDir: v.config, memoryDir: v.memory, stateDir, projectStateDir: v["project-state"] ?? join(homedir(), ".local", "state", "agent-swarm", cfg.project.name), matrix, workers: v["workers-stub"] ? stubWorkers : v["dispatcher-dir"] ? new DispatcherClient({ dir: v["dispatcher-dir"] }) : undefined, ghTimeoutMs: process.env.SUPERAGENT_GH_TIMEOUT_S ? Number(process.env.SUPERAGENT_GH_TIMEOUT_S) * 1000 : undefined });
  // The way out is guaranteed: a stop that waits for a hung run must not keep launchd from restarting the program.
  const quit = async () => {
    setTimeout(() => process.exit(0), 20_000).unref?.();
    try { await d.stop(); await matrix.stop?.(); } catch (e) { console.error(`[lead] stop: ${(e as Error).message}`); }
    process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  await d.start();
}

async function leadMain(v: { config: string; memory?: string; state?: string; "project-state"?: string; matrix?: string; lead: string; check?: boolean; reindex?: boolean; "superagent-memory"?: string; "dispatcher-dir"?: string }, cfg: ReturnType<typeof loadConfig>) {
  const lead = loadLead(v.config, v.lead, cfg.project);
  const memoryDir = v.memory ?? leadMemoryDir(v.config, cfg.project.name, v.lead);
  const superagentMemory = [...(v["superagent-memory"] ? [v["superagent-memory"]] : []), resolve(dirname(resolve(v.config)), `${cfg.project.name}-memory`)];
  const budgetProblems = leadBudgetProblems(v.config, cfg.project);
  if (v.check) {
    assertOwnMemory(memoryDir, superagentMemory, v.lead);
    console.log(`project ${cfg.project.name}; lead ${lead.name} (${lead.id}); model ${lead.model}`);
    console.log(`repositories: ${lead.repos.join(", ") || "none"}; upstream (read-only): ${lead.upstream.join(", ") || "none"}; askers besides the owner: ${lead.askers.join(", ") || "none"}`);
    console.log(`memory ${memoryDir}`);
    console.log(`its schedules: ${cfg.schedules.filter((s) => s.owner === `lead:${lead.id}`).map((s) => `${s.id} (${s.schedule}${s.subagent ? `, subagent ${s.subagent}` : ""})`).join(", ") || "none"}`);
    const problems = [...budgetProblems, ...scheduleProblems(cfg)];
    if (problems.length) throw new Error(problems.join("\n"));
    return;
  }
  for (const p of budgetProblems) console.error(`[lead ${v.lead}] ERROR ${p}`);
  if (v.reindex) {
    assertOwnMemory(memoryDir, superagentMemory, v.lead);
    claimMemory(memoryDir, v.lead);
    const m = new Memory(memoryDir);
    m.init();
    console.log(`indexed ${m.reindex()} files`);
    return;
  }
  const stateDir = v.state ?? leadStateDir(homedir(), cfg.project.name, v.lead);
  const matrix = makeMatrix({ project: cfg.project, stateDir, override: v.matrix, lead });
  await matrix.start?.();
  const d = new LeadDaemon({
    configDir: v.config, lead: v.lead, memoryDir, superagentMemory, matrix, stateDir,
    projectStateDir: v["project-state"] ?? join(homedir(), ".local", "state", "agent-swarm", cfg.project.name),
    ...(v["dispatcher-dir"] ? { workers: new DispatcherClient({ dir: v["dispatcher-dir"], caller: `lead-${v.lead}` }) } : {}),
    ghTimeoutMs: process.env.SUPERAGENT_GH_TIMEOUT_S ? Number(process.env.SUPERAGENT_GH_TIMEOUT_S) * 1000 : undefined,
  });
  // The way out is guaranteed: a stop that waits for a hung run must not keep launchd from restarting the program.
  const quit = async () => {
    setTimeout(() => process.exit(0), 20_000).unref?.();
    try { await d.stop(); await matrix.stop?.(); } catch (e) { console.error(`[superagent] stop: ${(e as Error).message}`); }
    process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  await d.start();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
