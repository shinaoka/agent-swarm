import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { leadLedgers } from "../src/ledger/peers.js";
import { makeConfigDir, tmp } from "./helpers.js";

const ledgerAt = (root: string) => { mkdirSync(join(root, "tasks"), { recursive: true }); writeFileSync(join(root, "tasks", "events.jsonl"), ""); };

describe("the superagent's view of the leads' ledgers", () => {
  it("finds a lead's memory next to the superagent's own memory directory", () => {
    const config = makeConfigDir();                        // <tmp>/config
    mkdirSync(join(config, "leads"), { recursive: true });
    writeFileSync(join(config, "leads", "a.toml"), 'name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\n');
    const memory = tmp();                                  // <tmp2>/memory
    const lead = join(memory, "lead-a");
    ledgerAt(lead);
    const views = leadLedgers(config, "demo", {}, join(memory, "superagent"))();
    expect(views.map((v) => v.scope)).toEqual(["lead:a"]);
  });

  it("is empty when no lead's ledger exists, and an explicit mapping wins", () => {
    const config = makeConfigDir();
    mkdirSync(join(config, "leads"), { recursive: true });
    writeFileSync(join(config, "leads", "a.toml"), 'name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\n');
    expect(leadLedgers(config, "demo", {}, join(tmp(), "superagent"))()).toEqual([]);
    const custom = tmp();
    ledgerAt(custom);
    expect(leadLedgers(config, "demo", { a: custom }, join(tmp(), "superagent"))().map((v) => v.scope)).toEqual(["lead:a"]);
  });
});
