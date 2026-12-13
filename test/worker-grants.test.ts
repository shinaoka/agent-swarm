import { describe, expect, it } from "vitest";
import { withGrants } from "../src/daemon.js";
import type { WorkerPort } from "../src/tools/context.js";

/** A port as the real one is: a class, its methods on the prototype. */
class ClassPort implements WorkerPort {
  async spawn(a: { slot?: string }) { return `spawned ${a.slot ?? "chosen"}`; }
  async list() { return "list"; }
  async tail(a: { name: string }) { return `tail ${a.name}`; }
  async send(a: { name: string; text: string }) { return `send ${a.name} ${a.text}`; }
  async kill(a: { name: string }) { return `kill ${a.name}`; }
}

describe("the worker port with a hook on spawn", () => {
  it("still has every method of a class instance, and records a grant only after spawn succeeds", async () => {
    const granted: string[] = [];
    const w = withGrants(new ClassPort(), (s) => granted.push(s));
    expect(await w.list()).toBe("list");
    expect(await w.tail({ name: "w1" })).toBe("tail w1");
    expect(await w.send({ name: "w1", text: "hi" })).toBe("send w1 hi");
    expect(await w.kill({ name: "w1" })).toBe("kill w1");
    expect(granted).toEqual([]);
    expect(await w.spawn({ kind: "claude", slot: "here-w1" })).toBe("spawned here-w1");
    expect(granted).toEqual(["here-w1"]);
  });

  it("a refused spawn records nothing", async () => {
    const granted: string[] = [];
    const bad = new ClassPort();
    bad.spawn = async () => { throw new Error("refused"); };
    await expect(withGrants(bad, (s) => granted.push(s)).spawn({ kind: "claude", slot: "x" })).rejects.toThrow("refused");
    expect(granted).toEqual([]);
  });
});
