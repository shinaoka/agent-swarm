import { describe, expect, it } from "vitest";
import { Lanes } from "../src/lanes.js";


describe("the owner does not wait behind colleagues", () => {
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
