import { describe, expect, it } from "vitest";
import { STALL_RECHECK_MS, StallDeduper } from "../src/ledger/stall.js";

describe("a stall finding is not sent again while it is the same finding in the same state (#308)", () => {
  it("holds a finding with the same key, and sends it again when its state changes or the recheck time passes", () => {
    const d = new StallDeduper();
    const a = { key: "silent:p1.1:2026-12-28T01:00:00Z", detail: "p1.1: no movement for 3h" };
    const t0 = 1_000_000;
    expect(d.fresh([a], t0)).toHaveLength(1);
    // the elapsed hours in the detail change, the state does not: no wake
    expect(d.fresh([{ ...a, detail: "p1.1: no movement for 4h" }], t0 + 3_600_000)).toHaveLength(0);
    // a new state (a new head / CI / wait time): sent at once
    expect(d.fresh([{ key: "silent:p1.1:2026-12-28T02:00:00Z", detail: "p1.1: no movement for 1h" }], t0 + 3_600_000)).toHaveLength(1);
    // the same finding still true after the recheck time: sent again
    const again = { key: "silent:p1.1:2026-12-28T02:00:00Z", detail: "p1.1: no movement for 7h" };
    expect(d.fresh([again], t0 + 3_600_000 + STALL_RECHECK_MS)).toHaveLength(1);
  });

  it("forgets a finding that disappeared, so its recurrence is news", () => {
    const d = new StallDeduper();
    const a = { key: "ci_red:p1.1:head1", detail: "red" };
    expect(d.fresh([a], 1000)).toHaveLength(1);
    expect(d.fresh([], 2000)).toHaveLength(0);
    expect(d.fresh([a], 3000)).toHaveLength(1);
  });
});
