import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { GithubApi } from "../github.js";
import { shellSplit } from "../util.js";
import { githubPatrol } from "./patrol.js";

const exec = promisify(execFile);

export interface GateResult { code: number; out: string }
export type GateRunner = (gate: string) => Promise<GateResult>;

/**
 * Run a gate: a framework gate by name, or an executable in the configuration's `gates/`.
 * A gate that cannot run, or runs too long, is a failure (`code` ≠ 0), never output.
 */
export function makeGateRunner(configDir: string, gh: GithubApi, members: string[] = [], timeoutMs = 120_000): GateRunner {
  return async (gate) => {
    const [name, ...args] = shellSplit(gate);
    try {
      if (name === "github-patrol") return { code: 0, out: await githubPatrol(args, gh, members) };
      const script = join(configDir, "gates", name ?? "");
      if (!name || name.includes("/") || !existsSync(script)) return { code: 127, out: `unknown gate: ${name}` };
      const { stdout } = await exec(script, args, { cwd: configDir, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 });
      return { code: 0, out: stdout };
    } catch (e: any) {
      return { code: typeof e.code === "number" ? e.code : 1, out: String(e.stderr || e.message || e).slice(0, 2000) };
    }
  };
}

/** The exit code of a `done_when: gate` script. */
export const gateExitCode = (run: GateRunner) => async (script: string) => (await run(script)).code;
