import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { levelForKinds } from "../src/reasoning-by-wake.js";
import { makeConfigDir } from "./helpers.js";

const withTable = () => {
  const cfg = loadConfig(makeConfigDir());
  (cfg.project as any).reasoningByWake = { dispatch: "off", stall: "off" };
  (cfg.project as any).custom = { ...(cfg.project as any).custom, reasoningEffort: "low" };
  return cfg.project;
};

describe("the reasoning level per wake kind (#260)", () => {
  const withTableLocal = () => {
    const cfg = loadConfig(makeConfigDir());
    (cfg.project as any).reasoningByWake = { dispatch: "off", stall: "off" };
    (cfg.project as any).custom = { ...(cfg.project as any).custom, reasoningEffort: "low" };
    return cfg.project;
  };

  it("dispatch and stall run with thinking off, every other kind keeps the default", () => {
    const p = withTableLocal();
    expect(levelForKinds(p, ["dispatch"])).toBe("off");
    expect(levelForKinds(p, ["stall"])).toBe("off");
    expect(levelForKinds(p, ["owner"])).toBe("low");
    expect(levelForKinds(p, ["batch"])).toBe("low");
  });

  it("a run holding several kinds takes the highest level", () => {
    const p = withTableLocal();
    expect(levelForKinds(p, ["dispatch", "stall"])).toBe("off");
    expect(levelForKinds(p, ["dispatch", "owner"])).toBe("low");
    expect(levelForKinds(p, ["stall", "ask"])).toBe("low");
  });

  it("without the table every run is the configured default", () => {
    const cfg = loadConfig(makeConfigDir());
    (cfg.project as any).custom = { ...(cfg.project as any).custom, reasoningEffort: "low" };
    expect(levelForKinds(cfg.project, ["dispatch"])).toBe("low");
    expect(levelForKinds(cfg.project, ["owner"])).toBe("low");
  });

  it("a wrong kind or level is refused at load, naming it", () => {
    const dir = makeConfigDir();
    const f = `${dir}/project.toml`;
    const fs = require("node:fs") as typeof import("node:fs");
    const text = fs.readFileSync(f, "utf8");
    fs.writeFileSync(f, `${text}\n[models.reasoning_by_wake]\ndispatch = "off"\nnot_a_kind = "off"\n`);
    expect(() => loadConfig(dir)).toThrow(/unknown wake kind "not_a_kind"/);
    fs.writeFileSync(f, `${text}\n[models.reasoning_by_wake]\ndispatch = "silent"\n`);
    expect(() => loadConfig(dir)).toThrow(/models\.reasoning_by_wake\.dispatch must be one of off, low, high, max/);
  });
});


describe("a dispatch run thinks off, and a run of other kinds keeps the default (#260)", () => {
  const run = async (firstKind: string, seen: any[]) => {
    const { executeRun } = await import("../src/run.js");
    const { Inbox } = await import("../src/util.js");
    const { faux, tmp } = await import("./helpers.js");
    const { streamSimple, Type } = await import("@mariozechner/pi-ai");
    const { join } = await import("node:path");
    const f = faux();
    const tool = { name: "matrix_send", label: "matrix_send", description: "d", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }) };
    f.reg.setResponses([f.say("done")]);
    await executeRun({
      id: "r260", model: f.reg.getModel(), systemPrompt: "s", tools: [tool as any], context: "c", first: [{ kind: firstKind, text: "x" }] as any,
      inbox: new Inbox<any>(), idleMs: 0, budget: { toolCalls: 1, toolMs: 60_000 }, requireAck: false, acked: () => true, handoverFraction: 0.5,
      transcriptPath: join(tmp(), "runs", "r260.jsonl"),
      reasoningFor: (kinds: string[]) => levelForKinds(withTable(), kinds),
      streamFn: (model: any, context: any, options: any) => { seen.push(options); return streamSimple(model, context, options); },
    } as any);
    f.reg.unregister();
  };

  it("a dispatch run sends reasoning off (and no reasoningEffort), an owner run sends low", async () => {
    const dispatchSeen: any[] = [];
    await run("dispatch", dispatchSeen);
    expect(dispatchSeen[0]?.reasoning).toBe("off");
    expect(dispatchSeen[0]?.reasoningEffort).toBeUndefined();
    const ownerSeen: any[] = [];
    await run("owner", ownerSeen);
    expect(ownerSeen[0]?.reasoning).toBe("low");
    expect(ownerSeen[0]?.reasoningEffort).toBe("low");
  });
});

describe("the run records its reasoning level (#260)", () => {
  it("the transcript's first line says reasoning: off for a dispatch run", async () => {
    const { executeRun } = await import("../src/run.js");
    const { Inbox } = await import("../src/util.js");
    const { faux, tmp } = await import("./helpers.js");
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const f = faux();
    const dir = tmp();
    const path = join(dir, "runs", "r.jsonl");
    f.reg.setResponses([f.say("done")]);
    await executeRun({
      id: "r", model: f.reg.getModel(), systemPrompt: "s", tools: [], context: "c", first: [{ kind: "dispatch", text: "x" }] as any,
      inbox: new Inbox<any>(), idleMs: 0, budget: { toolCalls: 1, toolMs: 60_000 }, requireAck: false, acked: () => true, handoverFraction: 0.5,
      transcriptPath: path, reasoningFor: (kinds: string[]) => levelForKinds(withTable(), kinds),
    } as any);
    const first = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
    expect(first.header).toBe("reasoning: off");
    f.reg.unregister();
  });
});
