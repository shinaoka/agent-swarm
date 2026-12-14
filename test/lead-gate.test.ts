import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LeadDaemon } from "../src/lead.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

/** A lead whose interval is long enough that a second message inside it must wait (#127). */
function boot(f: ReturnType<typeof faux>, interval: number) {
  const dir = makeConfigDir();
  mkdirSync(join(dir, "leads"));
  writeFileSync(join(dir, "leads", "demo.toml"), `name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["ACC", "@evo-w1:x"]\n`);
  // the fixture sets min_interval_seconds = 0 (its tests are about what a message does); this one is about the interval
  const cfg = readFileSync(join(dir, "project.toml"), "utf8").replace("min_interval_seconds = 0", `min_interval_seconds = ${interval}`);
  writeFileSync(join(dir, "project.toml"), cfg);
  const held: string[] = [];
  const matrix = new FakeMatrix();
  const d = new LeadDaemon({ configDir: dir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: (m) => held.push(m) });
  return { d, matrix, logs: held };
}

describe("a lead's interval holds an agent's message, not the owner's (#127)", () => {
  it("starts one run for two worker messages a minute apart, and never holds the owner", async () => {
    const f = faux();
    const { d, matrix, logs } = boot(f, 600);
    let runs = 0;
    router(f, { parent: [() => { runs++; return f.say("ok"); }] });
    // a worker's report: no question, so it waits for the interval
    await d.handleMention(matrix.incoming("$w1", "head 1234567 pushed", { sender: "@evo-w1:x", room: "!owner:x" }));
    await d.lanes.idle();
    await d.handleMention(matrix.incoming("$w2", "diff stat: 2 files", { sender: "@evo-w1:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(logs.join("\n")).toContain("run gate:");
    // the owner is answered at once, whatever the interval says
    await d.handleMention(matrix.incoming("$o1", "what happened?", { sender: "@owner:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(runs).toBeGreaterThanOrEqual(1);
    // the owner's own thread was never held: the hold names the worker's lane and only that
    expect(logs.join("\n")).toContain("thread:$w");
    expect(logs.join("\n")).not.toContain("thread:$o1");
    f.reg.unregister();
  });
});

describe("a held relay reaches the lead whole (#149)", () => {
  it("keeps every character of a long message in the batch", async () => {
    const { batchText } = await import("../src/lead.js");
    const long = `relay: ${"item of the owner's instruction. ".repeat(60)}end-of-relay`;
    const text = batchText([{ lane: "thread:$t", item: { senderId: "@sa:x", text: long } }]);
    expect(text).toContain(long);
    expect(text).toContain("end-of-relay");
  });
});
