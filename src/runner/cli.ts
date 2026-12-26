#!/usr/bin/env node
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { readFileSync } from "node:fs";
import { loadRunnerConfig } from "./config.js";
import { AgyAdapter } from "./agy.js";
import { ClaudeAdapter } from "./claude.js";
import { PiAdapter } from "./pi.js";
import { startKeyProxy, type KeyProxy } from "./keyproxy.js";
import type { CliAdapter } from "./adapter.js";
import { Runner } from "./runner.js";

const USAGE = `worker-runner [--config <runner.json>] [--cli claude|pi|agy] [--command <program>] [--permission-mode <mode>]
              [--allowed-tools <rule>]... [--turn-timeout-seconds N] [--max-post-bytes N] [--no-matrix-tools] [-- <extra cli args>]
              pi only: --provider <id> --model <id> (--base-url <url> --api <openai-completions|...> --api-key-env <VAR> | --pi-auth self)
                      [--agent-dir <dir>]  (--pi-auth self: pi uses its own auth, for an OAuth provider such as openai-codex)
  --config defaults to .agent/runner.json (in the working directory, the slot). --command defaults to the cli's name.
  pi: the endpoint is written to a models.json in --agent-dir (default .agent/pi, next to the config); the key is read from
  the environment variable named by --api-key-env when pi sends a request, and is never written anywhere.
exit: 0 clean stop, 1 the worker failed (and said so in the thread), 2 bad usage or config`;

function fail(msg: string): never {
  process.stderr.write(`worker-runner: ${msg}\n${USAGE}\n`);
  process.exit(2);
}

/** The one spelling of the flag: the parser stores under it and the branch reads it (#129 — the first fix stored `pi-auth`
 *  and read `auth`; the second matched the bare name against `--pi-auth` and the argument was rejected as unknown). */
const PI_AUTH_ARG = "--pi-auth";
const PI_AUTH_KEY = PI_AUTH_ARG.slice(2);

/** The value of `--model` in the arguments after `--` (claude and agy take theirs there). */
const modelArg = (args: string[]): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--model") return args[i + 1];
    const m = /^--model=(.+)$/.exec(args[i]);
    if (m) return m[1];
  }
  return undefined;
};

const argv = process.argv.slice(2);
const dd = argv.indexOf("--");
const extraArgs = dd >= 0 ? argv.slice(dd + 1) : [];
const args = dd >= 0 ? argv.slice(0, dd) : argv;
const o: { config: string; cli: string; command?: string; mode?: string; tools: string[]; timeout: number; maxPost?: number; matrixTools: boolean; pi: Record<string, string> } =
  { config: ".agent/runner.json", cli: "claude", tools: [], timeout: 1800, matrixTools: true, pi: {} };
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
  // The key is written where the check reads it: `--pi-auth self` was stored as `pi-auth` and read as `auth`, so every pi
  // worker exited 2 asking for an api-key-env (#129). One constant, used by both.
  else if (a === PI_AUTH_ARG) o.pi[PI_AUTH_KEY] = val();
  else if (["--provider", "--model", "--base-url", "--api", "--api-key-env", "--agent-dir"].includes(a)) o.pi[a.slice(2)] = val();
  else fail(`unknown argument ${JSON.stringify(a)}`);
}
if (o.cli !== "claude" && o.cli !== "pi" && o.cli !== "agy") fail(`unsupported --cli ${JSON.stringify(o.cli)} (claude, pi or agy)`);
if (o.cli === "claude" && Object.keys(o.pi).length) fail("--provider, --model, --base-url, --api, --api-key-env and --agent-dir belong to --cli pi (for claude, pass --model after --)");
if (!(o.timeout > 0) || (o.maxPost !== undefined && !(o.maxPost > 100))) fail("bad number");

let cfg;
try { cfg = loadRunnerConfig(resolve(o.config)); } catch (e) { fail((e as Error).message); }

// stdout is the slot's log: tmux pipes it to the file that `agentd tail` reads.
const log = (line: string) => process.stdout.write(`${new Date().toISOString()} ${line.replace(/\n/g, "\n  ")}\n`);

let adapter: CliAdapter;
let proxy: KeyProxy | undefined;
/** #238: which CLI and model this runner was started with, recorded for the verdict line it posts. */
let provenance: { cli: string; model?: string } | undefined;
if (o.cli === "pi") {
  const need = (k: string) => o.pi[k] ?? fail(`--cli pi needs --${k}`);
  // `--pi-auth self`: pi authenticates itself (an OAuth provider such as openai-codex), so there is no API key for the proxy
  // to add and no endpoint to write. That is how a worker runs on a subscription pi already holds (owner, 2026-12-13).
  provenance = { cli: "pi", model: o.pi.model };
  if (o.pi[PI_AUTH_KEY] === "self") {
    adapter = new PiAdapter({
      command: [o.command ?? "pi"],
      provider: { name: need("provider"), model: need("model"), baseUrl: "", api: "", apiKeyEnv: "", apiKey: "", selfAuth: true } as any,
      agentDir: resolve(o.pi["agent-dir"] ?? join(dirname(resolve(o.config)), "pi")),
      extraArgs,
      env: { ...process.env },
    });
  } else {
  const keyName = need("api-key-env");
  // The worker's tmux session is started by the agentd daemon, whose environment may predate a secret added later:
  // fall back to the deployment's secrets file (0600), which the runner is trusted with anyway.
  const keyFromFile = (name: string): string | undefined => {
    try {
      for (const line of readFileSync(join(homedir(), ".config/agent-swarm/secrets.env"), "utf8").split("\n")) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (m && m[1] === name) return m[2].replace(/^['"]|['"]$/g, "").trim();
      }
    } catch { /* no secrets file */ }
    return undefined;
  };
  const key = process.env[keyName] ?? keyFromFile(keyName);
  if (!key) fail(`the environment variable ${keyName} (--api-key-env) is not set: the runner holds the key for the worker's proxy`);
  // The worker never has the key: the runner calls the provider for it through a localhost proxy that adds the header; pi gets
  // the proxy's URL and a placeholder key, and an environment without the variable. Nothing of the key is written to the slot.
  proxy = await startKeyProxy({ upstream: need("base-url"), key, log: (l) => log(`key proxy: ${l}`) });
  const env = { ...process.env };
  delete env[keyName];
  adapter = new PiAdapter({
    command: [o.command ?? "pi"],
    provider: { name: need("provider"), model: need("model"), baseUrl: proxy.url, api: need("api"), apiKeyEnv: keyName, apiKey: proxy.token },
    agentDir: resolve(o.pi["agent-dir"] ?? join(dirname(resolve(o.config)), "pi")),
    extraArgs, env,
  });
  }
} else if (o.cli === "agy") {
  // Antigravity: the model is agy's own name ("Gemini 4 Neon (Low)"); --model and --effort may also be passed after `--`.
  adapter = new AgyAdapter({ command: [o.command ?? "agy"], ...(o.mode ? { mode: o.mode } : {}), extraArgs });
  provenance = { cli: "agy", model: modelArg(extraArgs) ?? "agy" };
} else {
  const toolsEntry = resolve(dirname(fileURLToPath(import.meta.url)), "../channel/cli.js");
  const mcpConfig = o.matrixTools ? JSON.stringify({ mcpServers: { matrix: { command: process.execPath, args: [toolsEntry, resolve(o.config)] } } }) : undefined;
  adapter = new ClaudeAdapter({ command: [o.command ?? "claude"], permissionMode: o.mode, allowedTools: o.tools, mcpConfig, extraArgs });
  // #291: without this the claude slot's provenance file said unknown/unknown/unknown, and every claude verdict was refused by
  // the merge gate. The model is the name the wrapper passes after `--` (`--model opus`), which is enough to attribute it.
  provenance = { cli: "claude", model: modelArg(extraArgs) ?? "claude" };
}

const ac = new AbortController();
for (const s of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(s, () => ac.abort());
// The slot's own state dir holds the ids it has answered, so a restart does not replay a brief (#106). Only a real slot
// gets one: keyed by the slot name, a directory outside `projects/workers` (a test, a hand-run) would share one file.
const slotDir = process.cwd();
const inSlot = dirname(dirname(slotDir)).endsWith("projects");
const runner = new Runner(cfg, { adapter, log, ...(provenance ? { provenance } : {}), turnTimeoutMs: o.timeout * 1000, ...(inSlot ? { stateDir: join(homedir(), ".local", "state", "agentd", basename(slotDir)) } : {}), ...(o.maxPost ? { maxPostBytes: o.maxPost } : {}) });
const code = await runner.run(ac.signal);
await proxy?.stop();
process.exit(code);
