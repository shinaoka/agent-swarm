import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { RequestBook } from "../src/worker-requests.js";
import { dispatchContext } from "../src/session.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, tmp } from "./helpers.js";

const LEAD = `name = "lead-a"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["@lead-a:x"]\n`;
const DISPATCH = `[kind.claude]\nmachine = "evo"\ntemplate = "worker"\nslots = ["@evo-w2:swarm.shinaoka"]\nsenders = ["@superagent:swarm.shinaoka"]\nrooms = ["!owner:x"]\n`;
const MACHINES = `[machine.evo]\nnote = "Evo-X1"\n`;

describe("the slot/kind inventory comes from dispatch.toml (#177)", () => {
  it("loads the kinds' machines and slot names (the local part of the Matrix account)", () => {
    const dir = makeConfigDir({ "leads/lead-a.toml": LEAD, "machines.toml": MACHINES, "dispatch.toml": DISPATCH });
    expect(loadConfig(dir).dispatchKinds).toEqual({ claude: { machine: "evo", slots: ["evo-w2"] } });
    // a config without dispatch.toml has no inventory (the plain grant falls back to the lane instead of guessing)
    expect(loadConfig(makeConfigDir({ "leads/lead-a.toml": LEAD })).dispatchKinds).toEqual({});
  });

  it("a plain grant picks the kind's own slot, not a slot that only an old worker record names", async () => {
    const f = faux();
    const dir = makeConfigDir({ "leads/lead-a.toml": LEAD, "machines.toml": MACHINES, "dispatch.toml": DISPATCH });
    const matrix = new FakeMatrix();
    const calls: any[] = [];
    const workers = {
      list: async () => "evo-w7\tclaude\tended\tevo\torg/repo p1.1\t/ww\tstarted now",
      spawn: async (a: any) => { calls.push(a); return "started worker evo-w2"; },
      tail: async () => "", send: async () => "", kill: async () => "",
    } as any;
    const d = new Daemon({ configDir: dir, memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), gateRunner: async () => ({ code: 0, out: "" }), packages: { published: async () => false }, resolveModel: () => f.reg.getModel(), log: () => {}, workers });
    await d.handleMention(matrix.incoming("$req1", "dispatch-input: worker-request\nlead: lead-a\nkind: claude\nrepo: org/repo\nstep: p1.1\npriority: 2\n\nfix it", { sender: "@lead-a:x", room: "!owner:x" }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "claude", slot: "evo-w2" });
    f.reg.unregister();
  });

  it("shows the dispatch lane the kinds and slots it may ask for", () => {
    const text = dispatchContext("machines text", new RequestBook(tmp()), "UTC", { claude: { machine: "evo", slots: ["evo-w2", "evo-w3"] } });
    expect(text).toContain("# kinds and slots (dispatch.toml)");
    expect(text).toContain("- claude: evo; slots evo-w2, evo-w3");
    // no dispatch kinds: no empty section
    expect(dispatchContext("machines text", new RequestBook(tmp()), "UTC", {})).not.toContain("# kinds and slots");
  });
});
