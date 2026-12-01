import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, workRoomFor, workRoomsOf } from "../src/config.js";
import { Daemon } from "../src/daemon.js";
import { FakeGh, FakeMatrix, faux, makeConfigDir, router, tmp } from "./helpers.js";

const PROJECT_NO_ROOM = readFileSync(join(makeConfigDir(), "project.toml"), "utf8").replace(/^work_room.*\n/m, "");
const lead = (name: string, room?: string) => `name = "lead-${name}"\nrepos = ["org/repo"]\nmodel = "faux/m"\n${room ? `work_room = "${room}"\n` : ""}`;

describe("the work room of the superagent", () => {
  it("is the project's work_room when there is one", () => {
    expect(workRoomFor(loadConfig(makeConfigDir()))).toBe("!work:x");
  });

  it("is the only lead's own work room when the project names none (the layout of the local deployment)", () => {
    const cfg = loadConfig(makeConfigDir({ "project.toml": PROJECT_NO_ROOM, "leads/a.toml": lead("a", "!leadwork:x") }));
    expect(cfg.project.matrix.workRoom).toBeUndefined();
    expect(workRoomFor(cfg)).toBe("!leadwork:x");
    expect(workRoomsOf(cfg)).toEqual(["!leadwork:x"]);
  });

  it("with several leads must be told which; with none it is an error that says where to set it", () => {
    const two = loadConfig(makeConfigDir({ "project.toml": PROJECT_NO_ROOM, "leads/a.toml": lead("a", "!wa:x"), "leads/b.toml": lead("b", "!wb:x") }));
    expect(() => workRoomFor(two)).toThrow(/several work rooms: name the lead/);
    expect(workRoomFor(two, "b")).toBe("!wb:x");
    expect(workRoomFor(two, "lead:a")).toBe("!wa:x");
    expect(() => workRoomFor(two, "zzz")).toThrow(/no such lead/);
    expect(() => workRoomFor(loadConfig(makeConfigDir({ "project.toml": PROJECT_NO_ROOM })))).toThrow(/no work room/);
  });

  it("lets the superagent post into a job thread of the lead's work room (matrix_send room work, thread)", async () => {
    const f = faux();
    const matrix = new FakeMatrix();
    const d = new Daemon({ configDir: makeConfigDir({ "project.toml": PROJECT_NO_ROOM, "leads/a.toml": lead("a", "!leadwork:x") }), memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    router(f, { parent: [
      f.call("task_plan", { instruction: "$m1", title: "t", steps: [{ title: "s", done_when: { type: "owner_confirms" } }] }),
      f.call("matrix_send", { room: "work", thread: "$job1", body: "Also run the linter.", mentions: ["@worker-w1:x"], needs: "action" }),
      f.call("matrix_send", { room: "owner", body: "Told the worker.", mentions: ["@owner:x"] }),
      f.say("done"),
    ] });
    await d.handleMention(matrix.incoming("$m1", "tell the worker to lint too"));
    await d.lanes.idle();
    expect(matrix.sent.map((s) => [s.roomId, s.threadRoot, s.body])).toEqual([
      ["!leadwork:x", "$job1", "Also run the linter."],
      ["!owner:x", undefined, "Told the worker."],
    ]);
    f.reg.unregister();
  });

  it("refuses a colleague's mention in the owner's room (the lead is not there) and takes the same message in the lead's work room", async () => {
    const f = faux();
    const matrix = new FakeMatrix();
    const d = new Daemon({ configDir: makeConfigDir({ "project.toml": PROJECT_NO_ROOM, "leads/a.toml": lead("a", "!leadwork:x") }), memoryDir: tmp(), stateDir: tmp(), matrix, gh: new FakeGh(), resolveModel: () => f.reg.getModel(), log: () => {} });
    const results: string[] = [];
    const seen = (next: any) => (ctx: any) => { results.push(JSON.stringify(ctx.messages.at(-1))); return next; };
    router(f, { parent: [
      f.call("matrix_send", { room: "owner", body: "lead a, take this", mentions: ["@lead-a:x"], needs: "action" }),
      seen(f.call("matrix_send", { room: "work", lead: "a", body: "lead a, take this", mentions: ["@lead-a:x"], needs: "action" })), // the last message is the refusal
      f.call("matrix_send", { room: "owner", body: "Handed it over.", mentions: [] }),
      ...Array.from({ length: 8 }, () => f.say("done")),
    ] });
    await d.handleMention(matrix.incoming("$m1", "do it"));
    await d.lanes.idle();
    expect(results[0]).toMatch(/not sent: @lead-a:x is not in the owner's room/);
    expect(matrix.sent).toEqual([
      { roomId: "!leadwork:x", threadRoot: undefined, body: "lead a, take this", mentions: ["@lead-a:x"] },
      { roomId: "!owner:x", threadRoot: undefined, body: "Handed it over.", mentions: [] },
    ]);
    f.reg.unregister();
  });
});
