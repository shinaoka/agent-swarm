import { describe, expect, it } from "vitest";
import { Spend } from "../src/spend.js";
import { spendState } from "../src/state.js";
import { tmp } from "./helpers.js";

const T0 = new Date("2026-12-12T00:00:00Z");
const clock = () => T0;

describe("a subagent that produced nothing gives its budget slot back (#109)", () => {
  it("counts the run, then frees it, so the thread can start the replacement", () => {
    const s = new Spend(spendState(tmp()), clock, { dir: tmp(), agent: "lead-x" });
    expect(s.takeSubagent("$thread", 1)).toBe(true);
    expect(s.takeSubagent("$thread", 1)).toBe(false); // the limit is reached, the replacement cannot start
    s.releaseSubagent("$thread");                      // the abandoned run is released
    expect(s.takeSubagent("$thread", 1)).toBe(true);
    // releasing more than were taken is harmless
    s.releaseSubagent("$never");
    s.releaseSubagent("$never");
  });
});
