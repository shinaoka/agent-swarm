import { describe, expect, it } from "vitest";
import { Lanes } from "../src/lanes.js";


describe("the owner does not wait behind colleagues", () => {
  it("a lane started by the owner runs before a colleague's lane that is already waiting", async () => {
    const order: string[] = [];
    let release!: () => void;
    const lanes = new Lanes(async (_lane, first) => {
      order.push(first[0].text);
      if (order.length === 1) await new Promise<void>((r) => { release = r; }); // keep the first run in flight
    }, () => {}, true);
    lanes.dispatch("t:first", { kind: "other", text: "first" });
    await new Promise((r) => setTimeout(r, 5));
    lanes.dispatch("t:lead", { kind: "other", text: "lead report" });          // waits in the queue
    lanes.dispatch("t:owner", { kind: "owner", text: "owner question" }, { urgent: true });
    await new Promise((r) => setTimeout(r, 5));
    release();
    await lanes.idle();
    expect(order).toEqual(["first", "owner question", "lead report"]);
  });

  it("an urgent item is taken before the ones already queued", async () => {
    const taken: string[] = [];
    const lanes = new Lanes(async (_lane, first) => {
      for (const i of first) taken.push(i.text);
      if (taken.length === 1) {
        // while the first run is in progress, a colleague and then the owner arrive
        lanes.dispatch("t", { kind: "other", text: "colleague" });
        lanes.dispatch("t", { kind: "owner", text: "owner" }, { urgent: true });
      }
    }, () => {}, true);
    lanes.dispatch("t", { kind: "other", text: "first" });
    await lanes.idle();
    expect(taken).toEqual(["first", "owner", "colleague"]);
  });
});
