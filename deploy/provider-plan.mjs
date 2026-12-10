// Prints the provider every agent would use now, and why: the one place to ask, for the check script and for a human.
//   node deploy/provider-plan.mjs <config dir>
import { loadConfig } from "../dist/config.js";
import { providerPlan } from "../dist/model.js";

const dir = process.argv[2];
if (!dir) { console.error("usage: provider-plan.mjs <config dir>"); process.exit(2); }
const cfg = loadConfig(dir).project;
const plan = providerPlan(cfg, new Date());
console.log(JSON.stringify({ ...plan, unavailable: cfg.unavailable ?? [], utc: new Date().toISOString() }));
