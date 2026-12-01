#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRunnerConfig } from "./config.js";
import { ClaudeAdapter } from "./claude.js";
import { Runner } from "./runner.js";

const USAGE = `worker-runner [--config <runner.json>] [--cli claude] [--command <program>] [--permission-mode <mode>]
              [--allowed-tools <rule>]... [--turn-timeout-seconds N] [--max-post-bytes N] [--no-matrix-tools] [-- <extra cli args>]
  --config defaults to .agent/runner.json (in the working directory, the slot). --command defaults to the cli's name.
exit: 0 clean stop, 1 the worker failed (and said so in the thread), 2 bad usage or config`;

function fail(msg: string): never {
  process.stderr.write(`worker-runner: ${msg}\n${USAGE}\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const dd = argv.indexOf("--");
const extraArgs = dd >= 0 ? argv.slice(dd + 1) : [];
const args = dd >= 0 ? argv.slice(0, dd) : argv;
const o: { config: string; cli: string; command?: string; mode?: string; tools: string[]; timeout: number; maxPost?: number; matrixTools: boolean } =
  { config: ".agent/runner.json", cli: "claude", tools: [], timeout: 1800, matrixTools: true };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const val = () => args[++i] ?? fail(`${a} needs a value`);
  if (a === "--config") o.config = val();
  else if (a === "--cli") o.cli = val();
  else if (a === "--command") o.command = val();
  else if (a === "--permission-mode") o.mode = val();
  else if (a === "--allowed-tools") o.tools.push(val());
  else if (a === "--turn-timeout-seconds") o.timeout = Number(val());
  else if (a === "--max-post-bytes") o.maxPost = Number(val());
  else if (a === "--no-matrix-tools") o.matrixTools = false;
  else fail(`unknown argument ${JSON.stringify(a)}`);
}
if (o.cli !== "claude") fail(`unsupported --cli ${JSON.stringify(o.cli)} (only claude so far)`);
if (!(o.timeout > 0) || (o.maxPost !== undefined && !(o.maxPost > 100))) fail("bad number");

let cfg;
try { cfg = loadRunnerConfig(resolve(o.config)); } catch (e) { fail((e as Error).message); }

const toolsEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../channel/cli.js");
const mcpConfig = o.matrixTools ? JSON.stringify({ mcpServers: { matrix: { command: process.execPath, args: [toolsEntry, resolve(o.config)] } } }) : undefined;
const adapter = new ClaudeAdapter({ command: [o.command ?? "claude"], permissionMode: o.mode, allowedTools: o.tools, mcpConfig, extraArgs });

// stdout is the slot's log: tmux pipes it to the file that `agentd tail` reads.
const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line.replace(/\n/g, "\n  ")}\n`);
const ac = new AbortController();
for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, () => ac.abort());
const runner = new Runner(cfg, { adapter, log, turnTimeoutMs: o.timeout * 1000, ...(o.maxPost ? { maxPostBytes: o.maxPost } : {}) });
process.exit(await runner.run(ac.signal));
