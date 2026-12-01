import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LeadDaemon } from "../src/lead.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

// The superagent is the project's account (ACC in the test configuration); the lead lists it among its askers.
function boot(f: ReturnType<typeof faux>) {
  const dir = makeConfigDir();
  mkdirSync(join(dir, "leads"));
  writeFileSync(join(dir, "leads", "demo.toml"), `name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["ACC"]\n`);
  const matrix = new FakeMatrix();
  const d = new LeadDaemon({ configDir: dir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
  return { d, matrix };
}

describe("the superagent's hand-off to a lead", () => {
  it("is recorded as a delegation and accepted by task_plan: the steps say delegated_by the superagent, and no owner instruction appears", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let seen = "";
    router(f, { parent: [
      (ctx: any) => { seen = JSON.stringify(ctx.messages); return f.call("task_plan", { instruction: "$h1", title: "HELLO", steps: [{ title: "add HELLO.md", done_when: { type: "owner_confirms" } }] }); },
      f.call("matrix_send", { body: "Planned.", mentions: [] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$h1", "task (step p1.1): add HELLO.md", { sender: "ACC", room: "!owner:x" }));
    await d.lanes.idle();
    expect(seen).toContain("hand-off from the superagent");
    expect(seen).toContain("It is not an instruction of the owner");
    expect(d.memory.delegations()).toMatchObject([{ event_id: "$h1", from: "superagent", status: "planned" }]);
    expect(d.memory.instructions()).toEqual([]);
    const step = d.ledger.step("p1.1")!;
    expect(step.delegated_by).toEqual({ from: "superagent", event: "$h1" });
    expect(step.instruction).toBeUndefined();
    expect(d.ledger.plan("p1")!.instruction).toBeUndefined();
    f.reg.unregister();
  });

  it("an owner instruction in the same ledger is still an instruction, and an unknown id is refused", async () => {
    const f = faux();
    const { d, matrix } = boot(f);
    let refusal = "";
    router(f, { parent: [
      f.call("task_plan", { instruction: "$nope", title: "x", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }),
      (ctx: any) => { refusal = JSON.stringify(ctx.messages.at(-1)); return f.call("task_plan", { instruction: "$o1", title: "x", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }); },
      f.call("matrix_send", { body: "ok", mentions: [] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$o1", "do it", { sender: "@owner:x", room: "!owner:x" }));
    await d.lanes.idle();
    expect(refusal).toContain("not an owner instruction or a hand-off");
    expect(d.ledger.step("p1.1")).toMatchObject({ instruction: "$o1" });
    expect(d.ledger.step("p1.1")!.delegated_by).toBeUndefined();
    expect(d.memory.delegations()).toEqual([]);
    f.reg.unregister();
  });
});
