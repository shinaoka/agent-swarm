import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { workerReportTool } from "../src/tools/index.js";
import { FakeMatrix, makeConfigDir } from "./helpers.js";

const port = (list: string) => ({ spawn: async () => "", list: async () => list, tail: async () => "", send: async () => "", kill: async () => "" });
const tool = (list: string, matrix = new FakeMatrix()) => {
  const cfg = loadConfig(makeConfigDir());
  let answered = 0;
  const t = workerReportTool({ cfg, matrix, workers: port(list), onOwnerReply: () => { answered++; } } as any);
  return { t, matrix, answered: () => answered };
};

describe("worker_report", () => {
  it("posts the workers as one bullet each in the owner's room, at the top level and without a mention", async () => {
    const list = "evo-w1\tpi\trunning\tevo\ttensor4all/tensor4all-rs p12.1\t/home/u/x\tstarted 2026-12-02T00:00:00.000Z\nw2\tclaude\tended\tevo2\t\t/home/u/y\tstarted 2026-12-01T23:00:00.000Z, ended 2026-12-01T23:30:00.000Z";
    const { t, matrix, answered } = tool(list);
    const r: any = await t.execute("id", {} as any);
    // by default only the running workers (an ended one has no process and frees its slot)
    expect(matrix.sent).toEqual([{
      roomId: "!owner:x", threadRoot: undefined, mentions: [],
      body: "Workers (1 running):\n- evo-w1: pi, running, evo, tensor4all/tensor4all-rs p12.1 (started 2026-12-02T00:00:00.000Z)",
    }]);
    expect(r.content[0].text).toMatch(/^sent \S+ \(1 worker\)$/);
    expect(answered()).toBe(1); // the answer guarantee sees the owner answered
    // `all` includes the ended ones
    await t.execute("id", { all: true } as any);
    expect(matrix.sent[1].body).toBe("Workers (2):\n- evo-w1: pi, running, evo, tensor4all/tensor4all-rs p12.1 (started 2026-12-02T00:00:00.000Z)\n- w2: claude, ended, evo2 (started 2026-12-01T23:00:00.000Z, ended 2026-12-01T23:30:00.000Z)");
  });

  it("says none when no worker runs", async () => {
    const { t, matrix } = tool("no workers");
    await t.execute("id", {} as any);
    expect(matrix.sent.map((s) => [s.body, s.mentions])).toEqual([["Workers: none running.", []]]);
    await t.execute("id", { all: true } as any);
    expect(matrix.sent[1].body).toBe("Workers: none.");
  });
});
