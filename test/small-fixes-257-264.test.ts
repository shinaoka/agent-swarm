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

describe("a family request is granted plainly, and a stale look-again does not gate a free slot (#269)", () => {
  it("pi + model gpt expands to the GPT slots of every kind, mac first by table order", async () => {
    const { Daemon } = await import("../src/daemon.js");
    const d = Object.create(Daemon.prototype) as any;
    d.cfg = { dispatchKinds: { "pi-mac": { slots: ["mac-w4", "mac-w8"] }, "pi-evo": { slots: ["evo-w5"] }, "pi-deepseek-mac": { slots: ["mac-w9"] }, "claude-sonnet-mac": { slots: ["mac-w1"] } } };
    const of = (kind: string, ...slots: string[]) => slots.map((slot) => ({ slot, kind }));
    // The kind goes with its slot: under the family's first kind the dispatcher refused 6,690 grants in five hours.
    expect(d.slotsFor({ kind: "pi", model: "gpt" })).toEqual([...of("pi-mac", "mac-w4", "mac-w8"), ...of("pi-evo", "evo-w5")]);
    expect(d.slotsFor({ kind: "pi", model: "deepseek" })).toEqual(of("pi-deepseek-mac", "mac-w9"));
    expect(d.slotsFor({ kind: "pi-mac" })).toEqual(of("pi-mac", "mac-w4", "mac-w8"));
    expect(d.slotsFor({ kind: "nonsense" })).toEqual([]);
  });

  it("family_use keeps a special kind out of the family, and sends reviews to the review slots first", async () => {
    const { Daemon } = await import("../src/daemon.js");
    const d = Object.create(Daemon.prototype) as any;
    d.cfg = { dispatchKinds: {
      "pi-minisforum": { slots: ["minisforum-w4"] },
      "pi-mac": { slots: ["mac-w8"], familyUse: "reviews" },
      "claude-opus-evo": { slots: ["evo-w6"] },
      "claude-opus-medium-evo": { slots: ["evo-w10"], familyUse: "none" },
    } };
    const names = (r: object, review: boolean) => d.slotsFor(r, review).map((x: { slot: string; kind: string }) => `${x.kind}/${x.slot}`);
    expect(names({ kind: "pi", model: "gpt" }, true)).toEqual(["pi-mac/mac-w8", "pi-minisforum/minisforum-w4"]);
    expect(names({ kind: "pi", model: "gpt" }, false)).toEqual(["pi-minisforum/minisforum-w4"]);
    expect(names({ kind: "claude-opus" }, false)).toEqual(["claude-opus-evo/evo-w6"]);
    // Asked for by its full name, the special kind still answers.
    expect(names({ kind: "claude-opus-medium-evo" }, false)).toEqual(["claude-opus-medium-evo/evo-w10"]);
  });

  it("the grant starts the free slot under the kind that owns it", async () => {
    const { Daemon } = await import("../src/daemon.js");
    const d = Object.create(Daemon.prototype) as any;
    const spawned: { kind: string; slot: string }[] = [];
    d.cfg = { dispatchKinds: { "pi-minisforum": { slots: ["minisforum-w4"] }, "pi-mac": { slots: ["mac-w8"], familyUse: "reviews" } }, project: { matrix: { ownerRoom: "!o" } } };
    d.o = { workers: { list: async () => "minisforum-w4\tpi-minisforum\trunning\nmac-w8\tpi-mac\tended", spawn: async (a: { kind: string; slot: string }) => { spawned.push(a); return "started worker mac-w8"; } }, matrix: { send: async () => ({}) } };
    d.ledger = { peerViews: () => [] };
    d.requests = { close: () => {} };
    d.cursors = { value: { handled: [] } };
    d.clock = () => new Date();
    d.log = () => {};
    const ok = await d.grantPlain("$r", { lead: "bench", kind: "pi", model: "gpt", repo: "o/r", step: "p1.1", priority: 1, brief: "Review o/r#5 at head abc; report the verdict, no push", sender: "@lead:x" });
    expect(ok).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ kind: "pi-mac", slot: "mac-w8" });
  });

  it("the request text says a look-again time is a hint, not a gate", async () => {
    const { describeRequest } = await import("../src/worker-requests.js");
    const line = describeRequest({ id: "$r", lead: "a", kind: "pi", model: "gpt", repo: "o/r", priority: 1, brief: "b", at: new Date().toISOString(), until: new Date(Date.now() + 3600_000).toISOString() } as any, "Asia/Tokyo");
    expect(line).toMatch(/only a hint, and the program clears it as soon as a slot/);
  });
});

describe("family_use in dispatch.toml (#269)", () => {
  it("accepts reviews and none, and refuses any other word", () => {
    const kind = (use: string) => `${BASE}\n[machine.fam]\nlocal = true\n[kind.pi-fam]\nmachine = "fam"\ntemplate = "worker"\nslots = ["@fam-w1:x"]\nsenders = ["@superagent:x"]\nrooms = ["!r:x"]\nfamily_use = "${use}"\n`;
    expect(() => parseDispatch(kind("reviews"), { home: "/Users/x" })).not.toThrow();
    expect(() => parseDispatch(kind("none"), { home: "/Users/x" })).not.toThrow();
    expect(() => parseDispatch(kind("review"), { home: "/Users/x" })).toThrow(/family_use must be/);
  });
});

describe("a host-named request picks only that host (#290)", () => {
  it("hostsNamed finds the host named, and machineOfSlot strips the slot", async () => {
    const { Daemon } = await import("../src/daemon.js");
    const d = Object.create(Daemon.prototype) as any;
    // #296: only an explicit host request counts, and only for a host that has slots
    d.cfg = { dispatchKinds: { "pi-evo": { slots: ["evo-w8"] }, "pi-deepseek-mac": { slots: ["mac-w9"] } } };
    expect(d.hostsNamed("evo slot only; no other host has the key")).toEqual(["evo"]);
    expect(d.hostsNamed("slot on evo")).toEqual(["evo"]);
    // a bare mention is not a placement constraint (#296)
    expect(d.hostsNamed("run it on evo")).toEqual([]);
    // a mention of evo2 (reached over ssh, no slot of its own) is not a placement constraint
    expect(d.hostsNamed("one cell per sbatch job on evo2")).toEqual([]);
    expect(d.hostsNamed("needs minisforum")).toEqual([]);
    expect(d.hostsNamed("no host named")).toEqual([]);
    // #310: a generic rule about a host's slots is not a placement request (it took a family request off every other host)
    expect(d.hostsNamed("On any mac-wN slot do not run ps aux / ps -ef / pgrep -a; use ps -eo pid,comm,pcpu or pgrep -l.")).toEqual([]);
    expect(d.hostsNamed("CARGO_BUILD_JOBS=8 (4 on a mac slot).")).toEqual([]);
    expect(d.hostsNamed("prefer an evo slot")).toEqual([]);
    expect(d.hostsNamed("evo only")).toEqual(["evo"]);
    expect(d.machineOfSlot("mac-w9")).toBe("mac");
    expect(d.machineOfSlot("minisforum-w13")).toBe("minisforum");
    expect(d.machineOfSlot("evo2-w4")).toBe("evo2");
  });
});
