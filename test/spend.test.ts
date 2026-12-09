import { describe, expect, it } from "vitest";
import { Spend } from "../src/spend.js";
import { spendState } from "../src/state.js";
import { tmp } from "./helpers.js";

const T0 = new Date("2026-12-09T03:00:00Z");
const clock = () => T0;


describe("no ceiling (owner, 2026-12-09)", () => {
  it("treats a limit of 0 as unlimited, for the agent and the project", () => {
    const s = new Spend(spendState(tmp()), clock, { dir: tmp(), agent: "superagent" });
    s.add(50);
    expect(s.refusal(0)).toBeUndefined();
    expect(s.refusal(0, 0)).toBeUndefined();
    expect(s.refusal(5)).toMatchObject({ scope: "agent" });
    expect(s.refusal(5, 0)).toMatchObject({ scope: "agent" });
  });
});
