import { describe, expect, it } from "vitest";
import { dispatchWakeTool } from "../src/tools/index.js";

describe("dispatch_wake", () => {
  it("wakes the dispatch lane from a run that cannot start workers itself", async () => {
    const reasons: string[] = [];
    const t = dispatchWakeTool({ wakeDispatch: (r) => { reasons.push(r); return "dispatch"; } });
    const r: any = await t.execute("id", {} as any);
    expect(r.content[0].text).toBe("dispatch");
    expect(reasons).toHaveLength(1);
  });
  it("says so when there is no dispatcher", async () => {
    const t = dispatchWakeTool({});
    const r: any = await t.execute("id", {} as any);
    expect(r.content[0].text).toMatch(/not available/);
  });
});
