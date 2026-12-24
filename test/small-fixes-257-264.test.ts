import { describe, expect, it } from "vitest";
import { parseDispatch } from "../src/dispatcher/config.js";
import { leadIdOf, loadConfig, workRoomFor } from "../src/config.js";
import { DISPATCH_BASE as BASE, makeConfigDir } from "./helpers.js";

describe("a lead may be named by any of its four forms (#258)", () => {
  const cfg = loadConfig(makeConfigDir());
  it("id, lead:id, lead-id and @lead-id:server all resolve to the same lead", () => {
    const id = Object.keys(cfg.leads)[0];
    for (const form of [id, `lead:${id}`, `lead-${id}`, `@lead-${id}:swarm.shinaoka`]) expect(leadIdOf(cfg, form)).toBe(id);
    expect(leadIdOf(cfg, "lead-nonsense")).toBeUndefined();
    expect(() => workRoomFor(cfg, "lead-nonsense")).toThrow(/no such lead: lead-nonsense \(known: /);
  });
  it("an id that itself begins with lead- still resolves", () => {
    expect(leadIdOf(cfg, "lead-koushi")).toBe(leadIdOf(cfg, "koushi"));
  });
});

describe("a machine names its own facts directory (#263)", () => {
  const withMac = `${BASE}\n[machine.mac]\nlocal = true\nfacts_dir = "~/facts"\n`;
  it("parses the override and keeps it unexpanded (the target expands ~)", () => {
    const c = parseDispatch(withMac, { home: "/Users/x" });
    expect(c.machines.mac.factsDir).toBe("~/facts");
  });
  it("refuses a relative path", () => {
    expect(() => parseDispatch(`${BASE}\n[machine.mac]\nlocal = true\nfacts_dir = "facts"\n`, { home: "/Users/x" })).toThrow(/facts_dir must be an absolute path or start with ~/);
  });
});

describe("the run's tool list follows its thread (#259) and its views are named (#257)", () => {
  it("thread_summary is offered only with a thread, and the view list is one place", async () => {
    const { memoryWriteKinds, TASK_QUERY_VIEWS } = await import("../src/tools/index.js");
    expect(memoryWriteKinds(["memory", "thread_summary"], "$t1")).toEqual(["memory", "thread_summary"]);
    expect(memoryWriteKinds(["memory", "thread_summary"], undefined)).toEqual(["memory"]);
    expect(TASK_QUERY_VIEWS).toContain("step");
    expect(new Set(TASK_QUERY_VIEWS).size).toBe(TASK_QUERY_VIEWS.length);
  });
});
