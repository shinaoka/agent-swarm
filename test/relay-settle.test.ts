import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { stallCheck } from "../src/ledger/stall.js";
import { Memory } from "../src/memory.js";
import { FakeGh, tmp } from "./helpers.js";

const T0 = new Date("2026-12-24T01:40:00Z");
const STALL = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };

describe("a relay step whose work is finished is settled, not reported as stalled (#249)", () => {
  it("settles when the lead's step it names is done", async () => {
    const leadRoot = tmp();
    const lead = new Ledger(leadRoot, () => T0, { scope: "lead:hpc" });
    const plan = lead.createPlan({ title: "release", steps: [{ title: "publish the crates", done_when: { type: "tag_exists", repo: "o/r", tag: "v1" } }] }, "lead:hpc");
    lead.setState(plan.steps[0].id, "done", { actor: "program", evidence: "tag v1 exists" });
    const saRoot = tmp();
    const sa = new Ledger(saRoot, () => T0, { scope: "sa", peers: () => [lead] });
    const memory = new Memory(saRoot); memory.init();
    const { steps } = sa.createPlan({ title: "hpc lead: p1.1 を進め、0.17.0 の crate を publish", steps: [{ title: "relay", done_when: { type: "gate", script: "true" } }] }, "superagent");
    const rep = await stallCheck(sa, { gh: new FakeGh() as any, packages: { published: async () => false, versions: async () => ({ versions: [] }) } as any, gate: async () => 0 }, memory, STALL, T0);
    expect(rep.finished.map((s) => s.id)).toContain(steps[0].id);
    expect(rep.stalled.some((x) => x.id === steps[0].id)).toBe(false);
  });

  it("settles a release relay when every crate version it names is on the registry", async () => {
    const saRoot = tmp();
    const sa = new Ledger(saRoot, () => T0, { scope: "sa" });
    const memory = new Memory(saRoot); memory.init();
    const { steps } = sa.createPlan({ title: "p873.1 core lead: tenferro-tensor-core 0.17.0 と tenferro-fft 0.17.0 を publish", steps: [{ title: "relay the release", done_when: { type: "gate", script: "true" } }] }, "superagent");
    const published = new Set(["tenferro-tensor-core@0.17.0", "tenferro-fft@0.17.0"]);
    const packages = { published: async () => false, versions: async (_r: string, n: string) => ({ versions: [...published].map((k) => k.split("@")).filter(([c]) => c === n).map(([, v]) => ({ version: v, publishedAt: "2026-12-23T21:30:00Z" })) }) } as any;
    const rep = await stallCheck(sa, { gh: new FakeGh() as any, packages, gate: async () => 0 }, memory, STALL, T0);
    expect(rep.finished.map((s) => s.id)).toContain(steps[0].id);
    expect(rep.stalled.some((x) => x.id === steps[0].id)).toBe(false);
  });

  it("still reports a relay whose work is not finished", async () => {
    const saRoot = tmp();
    const sa = new Ledger(saRoot, () => T0, { scope: "sa" });
    const memory = new Memory(saRoot); memory.init();
    const { steps } = sa.createPlan({ title: "relay: tenferro-fft 0.18.0 を publish", steps: [{ title: "relay", done_when: { type: "gate", script: "true" } }] }, "superagent");
    const packages = { published: async () => false, versions: async () => ({ versions: [] }) } as any;
    sa.markReady(steps[0].id);
    // the gate does not pass, so the step's condition does not settle it either: the relay is genuinely unfinished
    const rep = await stallCheck(sa, { gh: new FakeGh() as any, packages, gate: async () => 1 }, memory, STALL, new Date("2026-12-24T03:00:00Z"));
    expect(rep.finished.some((s) => s.id === steps[0].id)).toBe(false);
  });
});
