import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readQueueSnapshot, writeQueueSnapshot } from "../src/queue-snapshot.js";
import { goneRequestWaits } from "../src/ledger/stall.js";
import { Ledger } from "../src/ledger/ledger.js";

describe("a waiting step whose request left the queue is reported (#309, part 4)", () => {
  const waiting = () => {
    const led = new Ledger(mkdtempSync(join(tmpdir(), "q-")), () => new Date("2026-12-28T00:00:00Z"));
    led.createPlan({ title: "p", steps: [{ title: "fix the mac job", kind: "job", handle: { request: "$Q1" }, done_when: { type: "pr_merged", repo: "org/repo", pr: 9 } }] }, "lead:demo");
    led.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: "a worker", until: "2026-12-29T00:00:00Z" });
    return led;
  };
  it("is silent while the request is pending, and reported once it is not", () => {
    const led = waiting();
    expect(goneRequestWaits(led, ["$Q1"])).toEqual([]);
    const found = goneRequestWaits(led, ["$other"]);
    expect(found).toHaveLength(1);
    expect(found[0].kind).toBe("request_gone");
    expect(found[0].detail).toContain("$Q1");
    expect(found[0].detail).toContain("no longer in the queue");
    // the state key: the same wait is not sent again, a different request id is
    expect(found[0].key).toBe("request_gone:p1.1:$Q1");
  });
  it("the queue snapshot is published and read back from the shared state", () => {
    const dir = mkdtempSync(join(tmpdir(), "qs-"));
    writeQueueSnapshot(dir, ["$A", "$B"], new Date("2026-12-28T00:00:00Z"));
    expect(readQueueSnapshot(dir)).toEqual({ at: "2026-12-28T00:00:00.000Z", pending: ["$A", "$B"] });
    expect(readQueueSnapshot(join(dir, "missing"))).toBeUndefined();
  });
});
