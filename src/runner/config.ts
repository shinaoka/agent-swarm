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

export function loadRunnerConfig(path: string): RunnerConfig {
  return parseRunnerConfig(readFileSync(path, "utf8"));
}
