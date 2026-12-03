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

describe("a lane whose run never returns", () => {
  it("is reported as stuck, given back, and a later message runs", async () => {
    const ran: string[] = [];
    const lanes = new Lanes(async (_lane, first) => {
      ran.push(first[0].text);
      if (first[0].text === "hung") await new Promise<void>(() => {}); // never settles
    }, () => {}, true);
    lanes.dispatch("t:1", { kind: "other", text: "hung" });
    await new Promise((r) => setTimeout(r, 10));
    expect(lanes.isBusy("t:1")).toBe(true);
    expect(lanes.stuck(Date.now() + 21 * 60_000, 20 * 60_000).map((x) => x.lane)).toEqual(["t:1"]);
    expect(lanes.abandon("t:1", "no result")).toBe(true);
    expect(lanes.isBusy("t:1")).toBe(false);
    // the lane answers again, and the serial gate was handed on rather than left held by the hung run
    lanes.dispatch("t:2", { kind: "other", text: "after" });
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual(["hung", "after"]);
  });
});
