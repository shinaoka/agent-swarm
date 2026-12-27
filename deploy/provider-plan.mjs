// Prints the provider every agent would use now, and why: the one place to ask, for the check script and for a human.
//   node deploy/provider-plan.mjs <config dir> [project state dir]
// #304: the provider-health file of the shared project state is read, so a provider recovered by the six-hourly probe is
// honoured here exactly as the agents do, and a retired provider is never named.
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";
import { providerPlan } from "../dist/model.js";
import { readHealth, usableAgainFor } from "../dist/provider-health.js";

const dir = process.argv[2];
if (!dir) { console.error("usage: provider-plan.mjs <config dir> [state dir]"); process.exit(2); }
const cfg = loadConfig(dir).project;
const stateDir = process.argv[3] ?? join(homedir(), ".local", "state", "agent-swarm", cfg.name);
const retired = cfg.retired ?? [];
const usableAgain = usableAgainFor(cfg, readHealth(stateDir), new Date());
const plan = providerPlan({ ...cfg, usableAgain }, new Date());
console.log(JSON.stringify({ ...plan, unavailable: cfg.unavailable ?? [], retired, usableAgain, utc: new Date().toISOString() }));
