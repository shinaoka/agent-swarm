import { readFileSync } from "node:fs";
import { parseChannelConfig, type ChannelConfig } from "../channel/config.js";

/** The channel config plus the lead, whom every answer of the worker mentions. One JSON file, 0600 (it holds a token). */
export interface RunnerConfig extends ChannelConfig {
  lead: string;
}

const USER_ID = /^@[^:\s]+:\S+$/;

export function parseRunnerConfig(text: string): RunnerConfig {
  const base = parseChannelConfig(text);
  const lead = (JSON.parse(text) as Record<string, unknown>).lead;
  if (typeof lead !== "string" || !USER_ID.test(lead)) throw new Error('runner config: "lead" must be a Matrix user id like @name:server');
  return { ...base, lead };
}

/**
 * #227: the Matrix access token is not in the slot. `<slot>/.agent/runner.json` holds the runtime data the agent may read;
 * the token lives in a 0600 file outside the slot, and agentd names it in RUNNER_TOKEN_FILE. The variable is removed from
 * this process's environment after the read, so the CLI the runner starts (the agent) never sees it.
 */
export function loadRunnerConfig(path: string, env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const text = readFileSync(path, "utf8");
  try {
    return parseRunnerConfig(text);
  } catch (e) {
    // #227: the slot's runner.json holds the runtime data only; the token is a 0600 file outside the slot, named by agentd
    // in RUNNER_TOKEN_FILE. Only that one missing field is filled from it: any other config error is reported as it is.
    if (!String((e as Error).message).includes('"access_token"')) throw e;
    const tokenFile = env.RUNNER_TOKEN_FILE;
    const raw = JSON.parse(text) as Record<string, unknown>;
    let token: string | undefined;
    if (tokenFile) {
      try {
        const secret = JSON.parse(readFileSync(tokenFile, "utf8")) as { access_token?: unknown };
        if (typeof secret.access_token === "string" && secret.access_token) token = secret.access_token;
      } catch { /* reported below, naming no secret material */ }
    }
    // removed from this process's environment, so the CLI the runner starts (the agent) never sees it
    delete env.RUNNER_TOKEN_FILE;
    delete process.env.RUNNER_TOKEN_FILE;
    if (!token) throw new Error(`channel config: "access_token" must be a non-empty string (it is not in ${path}, and RUNNER_TOKEN_FILE names no readable token file)`);
    raw.access_token = token;
    return parseRunnerConfig(JSON.stringify(raw));
  }
}
