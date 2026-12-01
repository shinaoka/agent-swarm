import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Daemon } from "../src/daemon.js";
import { LeadDaemon } from "../src/lead.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const OWNER = "@owner:x", LEAD = "@lead-a:x", SA = "@superagent:x";

function bootSa(f: ReturnType<typeof faux>) {
  const matrix = new FakeMatrix();
  const d = new Daemon({ configDir: makeConfigDir(), memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
  return { d, matrix };
}

function bootLead(f: ReturnType<typeof faux>) {
  const dir = makeConfigDir();
  mkdirSync(join(dir, "leads"));
  writeFileSync(join(dir, "leads", "demo.toml"), `name = "lead-demo"\nrepos = ["org/repo"]\nmodel = "faux/m"\naskers = ["ACC", "${LEAD}"]\n`);
  const matrix = new FakeMatrix();
  const d = new LeadDaemon({ configDir: dir, lead: "demo", memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
  return { d, matrix };
}

describe("the superagent makes no run for what asks nothing of it", () => {
  it("a lead's report at the top level of #sir is checked by one run that says nothing when it is right; a reply in the owner's thread and an acknowledgement wake nothing", async () => {
    const f = faux();
    const { d, matrix } = bootSa(f);
    let calls = 0;
    f.reg.setResponses(Array.from({ length: 20 }, () => () => {
      calls++;
      return calls === 1 ? f.call("task_query", { view: "leads" }) : f.say("The report matches the lead's step and the worker's answer; nothing to say.");
    }));
    await d.handleMention(matrix.incoming("$r1", `${OWNER} Report: the worker finished the job.`, { sender: LEAD })); // top-level: a report
    await d.handleMention(matrix.incoming("$r2", `${OWNER} Thanks, noted.`, { sender: LEAD, thread: "$r1" })); // an acknowledgement
    await d.handleMention(matrix.incoming("$r3", `${OWNER} Report: done.`, { sender: LEAD, thread: "$r1" })); // a reply, not a report
    await d.lanes.idle();
    expect(calls).toBe(2); // one run (read, judge), and it posted nothing
    expect(matrix.sent).toEqual([]);
    expect((d as any).cursors.value.handled.slice().sort()).toEqual(["$r1", "$r2", "$r3"]);
    f.reg.unregister();
  });

  it("a lead's message that asks something of it (no owner mention, not an acknowledgement) is a run", async () => {
    const f = faux();
    const { d, matrix } = bootSa(f);
    router(f, { parent: [f.call("matrix_send", { room: "work", body: "Use slot w2.", mentions: [LEAD], needs: "action" }), f.say("done")] });
    await d.handleMention(matrix.incoming("$q1", `${SA} Which slot should the worker use?`, { sender: LEAD }));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => [s.roomId, s.body, s.mentions])).toEqual([["!work:x", "Use slot w2.", [LEAD]]]);
    f.reg.unregister();
  });
});

describe("a lead makes no run for what asks nothing of it", () => {
  it("the superagent's answer \"started\" is recorded and not run; a colleague's acknowledgement is not run; \"refused\" and a real question are", async () => {
    const f = faux();
    const { d, matrix } = bootLead(f);
    router(f, { parent: [f.call("matrix_send", { body: "Retrying with another brief.", mentions: [], needs: "none" }), f.say("done")] });
    await d.handleMention(matrix.incoming("$a1", `${LEAD} lead-input: worker-answer $unknown started\nWorker here-w1 started.`, { sender: "ACC" }));
    await d.handleMention(matrix.incoming("$a2", "Got it, thanks.", { sender: "ACC" }));
    await d.lanes.idle();
    expect(matrix.sent).toEqual([]);
    expect((d as any).cursors.value.handled).toEqual(["$a1", "$a2"]);
    await d.handleMention(matrix.incoming("$a3", `${LEAD} lead-input: worker-answer $unknown refused\nNo free slot.`, { sender: "ACC" }));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => s.body)).toEqual(["Retrying with another brief."]);
    f.reg.unregister();
  });

  it("the program's own sentence for an unanswered question does not mention the colleague that asked", async () => {
    const f = faux();
    const { d, matrix } = bootLead(f);
    router(f, { parent: [f.say("hm"), f.say("hm")] });
    await d.handleMention(matrix.incoming("$q1", "Which Xcode?", { sender: LEAD })); // another lead asks
    await d.lanes.idle();
    expect(matrix.sent).toHaveLength(1);
    expect(matrix.sent[0].mentions).toEqual([]);
    f.reg.unregister();
  });
});

describe("matrix_send: what a mention of a colleague needs", () => {
  it("is refused without a stated need; with `none` it is sent without the colleague's mention; a repeat is not sent; an acknowledgement to a colleague is not sent", async () => {
    const f = faux();
    const { d, matrix } = bootSa(f);
    const results: string[] = [];
    const seen = (next: any) => (ctx: any) => { results.push(JSON.stringify(ctx.messages.at(-1))); return next; };
    router(f, { parent: [
      f.call("matrix_send", { room: "work", body: "Status: waiting for the worker.", mentions: [LEAD] }),
      seen(f.call("matrix_send", { room: "work", body: "Status: waiting for the worker.", mentions: [LEAD, OWNER], needs: "none" })),
      seen(f.call("matrix_send", { room: "work", body: "status: WAITING for the worker", mentions: [] })),
      seen(f.call("matrix_send", { room: "work", body: "Noted, thanks.", mentions: [LEAD], needs: "action" })),
      seen(f.say("done")), // the last message is the refusal of the acknowledgement
      f.call("matrix_send", { room: "owner", body: "Status noted.", mentions: [] }),
      ...Array.from({ length: 4 }, () => f.say("done")),
    ] });
    await d.handleMention(matrix.incoming("$m1", "status?"));
    await d.lanes.idle();
    expect(results[0]).toMatch(/not sent: you mention @lead-a:x.*needs/);
    expect(results[1]).toMatch(/sent .*needs none: @lead-a:x not woken/);
    expect(results[2]).toMatch(/not sent: you already sent this very message/);
    expect(results[3]).toMatch(/not sent: an acknowledgement/);
    expect(matrix.sent.map((s) => [s.body, s.mentions])).toEqual([["Status: waiting for the worker.", [OWNER]], ["Status noted.", []]]);
    f.reg.unregister();
  });
});
