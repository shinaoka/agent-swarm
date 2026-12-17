import { describe, expect, it } from "vitest";
import { RunGate, mayWake, stage, trickleAllowed } from "../src/run-gate.js";

describe("the minimum interval between runs (#126)", () => {
  it("holds a non-urgent wake until the interval has passed, and never holds the owner", () => {
    let now = 1_000_000;
    const g = new RunGate({ intervalMs: () => 600_000, now: () => now });
    expect(g.delay()).toBe(0); // the first run is not held
    g.noteStart();
    expect(g.delay()).toBe(600_000);
    expect(g.delay(true)).toBe(0); // the owner's own message
    now += 240_000;
    expect(g.delay()).toBe(360_000);
    now += 360_000;
    expect(g.delay()).toBe(0);
  });

  it("holds items and sends them together when the interval allows", async () => {
    let now = 0;
    const sent: string[] = [];
    const g = new RunGate({ intervalMs: () => 100, now: () => now });
    g.noteStart();
    now = 40;
    // the batch goes to one run, not one per lane (#127 follow-up)
    let batches = 0;
    const take = (batch: Array<{ lane: string; item: unknown }>) => { batches++; for (const h of batch) sent.push(`${h.lane}:${h.item}`); };
    g.hold("thread:a", "one", take);
    g.hold("thread:b", "two", take);
    expect(g.heldCount()).toBe(2);
    await new Promise((r) => setTimeout(r, 140));
    expect(sent).toEqual(["thread:a:one", "thread:b:two"]);
    expect(batches).toBe(1);
    g.stop();
  });

  it("keeps a program wake out of the message batch and runs every held wake (#175)", async () => {
    let now = 0;
    const g = new RunGate({ intervalMs: () => 100, now: () => now });
    g.noteStart();
    now = 40;
    const seen: string[] = [];
    let batches = 0;
    const take = (batch: Array<{ lane: string; item: unknown }>) => { batches++; for (const h of batch) seen.push(`${h.lane}:${h.item}`); };
    g.hold("thread:a", "one", take);
    g.holdWake("dispatch", () => seen.push("wake:dispatch"));
    g.holdWake("step", () => seen.push("wake:step"));
    expect(g.heldCount()).toBe(3);
    await new Promise((r) => setTimeout(r, 140));
    // the message batch carries the message only; both program wakes run on their own
    expect(seen).toEqual(["thread:a:one", "wake:dispatch", "wake:step"]);
    expect(batches).toBe(1);
    g.stop();
  });
});

describe("the daily budget narrows instead of stopping (#126)", () => {
  it("gives a stage from the spend, and each stage narrows what may wake the agent", () => {
    expect(stage(0, 4)).toBe(0);
    expect(stage(2.4, 4)).toBe(60);
    expect(stage(3.2, 4)).toBe(80);
    expect(stage(4.1, 4)).toBe(100);
    expect(stage(99, 0)).toBe(0); // no budget: nothing narrows
    // the owner and a direct reply always wake, whatever the stage
    for (const s of [0, 60, 80, 100] as const) { expect(mayWake("owner", s)).toBe(true); expect(mayWake("reply", s)).toBe(true); }
    // a digest and a patrol stop first; a worker ending still wakes at 80
    expect(mayWake("digest", 60)).toBe(false);
    expect(mayWake("patrol", 60)).toBe(false);
    expect(mayWake("worker", 80)).toBe(true);
    expect(mayWake("worker", 100)).toBe(false);
    expect(mayWake("stall", 80)).toBe(false);
  });
});

describe("a spent day slows down, it does not freeze (#126)", () => {
  it("lets one program wake an hour through at the last stage, and always the owner", () => {
    // spent: only the trickle
    expect(trickleAllowed("dispatch", 100, 0, 3_600_000)).toBe(false);
    expect(trickleAllowed("dispatch", 100, 3_600_000, 3_600_000)).toBe(true);
    expect(trickleAllowed("owner", 100, 0, 3_600_000)).toBe(true);
    expect(trickleAllowed("reply", 100, 0, 3_600_000)).toBe(true);
    // below the last stage the stage rule decides, not the trickle
    expect(trickleAllowed("digest", 60, 0, 3_600_000)).toBe(false);
    expect(trickleAllowed("worker", 80, 0, 3_600_000)).toBe(true);
  });
});
