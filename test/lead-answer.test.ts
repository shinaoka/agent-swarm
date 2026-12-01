import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LeadDaemon } from "../src/lead.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

describe("a lead answers the owner where they asked, whatever woke it", () => {
  it("a worker's report in the work room wakes it; matrix_send with the owner's message id goes into the owner's DM thread", async () => {
    const f = faux();
    const dir = makeConfigDir();
    mkdirSync(join(dir, "leads"));
    writeFileSync(join(dir, "leads", "demo.toml"), `name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["@worker1:x"]\n`);
    const matrix = new FakeMatrix();
    const d = new LeadDaemon({ configDir: dir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    router(f, { parent: [
      f.call("task_plan", { instruction: "$dm1", title: "t", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }),
      f.call("matrix_send", { body: "On it.", mentions: [] }),
      f.say("done"),
      // the worker's report wakes a run in the work room's thread; the answer still goes to the DM
      f.call("matrix_send", { instruction: "$dm1", body: "Done: abc.", mentions: ["@owner:x"] }),
      f.call("matrix_send", { instruction: "$nope", body: "x", mentions: [] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$dm1", "do the thing", { room: "!dm:x", dm: true }));
    await d.lanes.idle();
    expect(d.memory.instructions()).toMatchObject([{ event_id: "$dm1", room: "!dm:x", thread: "$dm1", status: "planned" }]);
    await d.handleMention(matrix.incoming("$w1", "Finished.", { sender: "@worker1:x", room: "!work:x", thread: "$job" }));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => [s.roomId, s.threadRoot, s.body, s.mentions])).toEqual([
      ["!dm:x", "$dm1", "On it.", []],
      ["!dm:x", "$dm1", "Done: abc.", ["@owner:x"]],
    ]);
    f.reg.unregister();
  });
});
