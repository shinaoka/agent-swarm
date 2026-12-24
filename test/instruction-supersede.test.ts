import { describe, expect, it } from "vitest";
import { applySupersedingInstruction, detectSuperseded } from "../src/instruction-supersede.js";
import { Ledger } from "../src/ledger/ledger.js";
import { Memory } from "../src/memory.js";
import { tmp } from "./helpers.js";

const A = {
  event_id: "$A", time: "2026-12-20T21:14:00Z", thread: "$t",
  body: "shinaoka/koushi-matrix#2531 を Mac worker で計測してください", status: "planned",
};
const B = {
  event_id: "$B", time: "2026-12-20T21:15:00Z", thread: "$t",
  body: "直前の #2531 の指示を置き換えます … 計測はしないでください … swarm がやるのは計測ツールの拡張だけ", status: "open",
};

describe("a replacing owner instruction (#216)", () => {
  it("is detected by replacement wording and the same thread/subject, and not for an unrelated follow-up", () => {
    const hit = detectSuperseded(B, [A]);
    expect(hit?.superseded.event_id).toBe("$A");
    expect(hit?.why).toMatch(/reply in its thread|same subject #2531/);
    expect(detectSuperseded({ ...B, thread: "$other", body: "別の件です" }, [A])).toBeUndefined();
    expect(detectSuperseded({ ...B, event_id: "$C", time: "2026-12-20T21:16:00Z", thread: "$t", body: "ありがとう" }, [A])).toBeUndefined();
    // a prohibition that is a reply to the instruction also replaces it
    expect(detectSuperseded({ event_id: "$C", time: "2026-12-20T21:16:00Z", thread: "$t", body: "計測はしないでください" }, [A])?.superseded.event_id).toBe("$A");
  });

  it("records the link, drops the superseded steps and keeps a step the replacement names", () => {
    const mem = new Memory(tmp());
    mem.init();
    const ledger = new Ledger(tmp());
    mem.appendJsonl("instructions.jsonl", { ...A });
    ledger.createPlan({ title: "measure #2531", instruction: "$A", steps: [
      { title: "run the harness", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v1" } },
      { title: "extend the tool", done_when: { type: "tag_exists", repo: "org/repo-a", tag: "v2" } },
    ] }, "lead:demo");
    const B2 = { ...B, body: "直前の #2531 の指示を置き換えます: 計測はしないでください。p1.2 は続けてください" };
    mem.appendJsonl("instructions.jsonl", { ...B2 });
    const r = applySupersedingInstruction({ memory: mem, ledger, instruction: B2, actor: "lead:demo" });
    expect(r.superseded).toBe("$A");
    expect(r.dropped).toEqual(["p1.1"]);
    expect(ledger.step("p1.1")!.state).toBe("dropped");
    expect(ledger.step("p1.1")!.dropped?.reason).toMatch(/superseded by owner instruction \$B/);
    expect(ledger.step("p1.2")!.state).not.toBe("dropped");
    const a = mem.instructions().find((i) => i.event_id === "$A")!;
    expect(a.superseded_by).toBe("$B");
    expect(a.status).toBe("closed");
    expect(mem.instructions().find((i) => i.event_id === "$B")!.supersedes).toBe("$A");
  });
});

describe("an instruction the lead answered is not a stall (#249 recurrence)", () => {
  it("a reply in the instruction's thread marks it answered, and the stall check leaves it alone", async () => {
    const { Ledger } = await import("../src/ledger/ledger.js");
    const { stallCheck } = await import("../src/ledger/stall.js");
    const { Memory } = await import("../src/memory.js");
    const { FakeGh, tmp } = await import("./helpers.js");
    const root = tmp();
    const memory = new Memory(root); memory.init();
    memory.appendJsonl("instructions.jsonl", { event_id: "$ins1", time: "2026-12-24T10:18:00Z", thread: "$t1", body: "record the 12-24 19:18 message", status: "open" });
    memory.markInstructionAnswered("$ins1", "lead:core", "2026-12-24T10:40:00Z");
    const ledger = new Ledger(tmp(), () => new Date("2026-12-25T02:28:00Z"), { scope: "lead:core" });
    const rep = await stallCheck(ledger, { gh: new FakeGh() as any, packages: { published: async () => false } as any, gate: async () => 0 }, memory, { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 }, new Date("2026-12-25T02:28:00Z"));
    expect(rep.stalled.some((x) => x.kind === "instruction_without_task")).toBe(false);
  });
});
