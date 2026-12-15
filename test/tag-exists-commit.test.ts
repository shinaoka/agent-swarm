import { describe, expect, it } from "vitest";
import { checkCondition, type World } from "../src/ledger/checks.js";
import { Ledger } from "../src/ledger/ledger.js";
import { tmp } from "./helpers.js";

const world = (tags: Map<string, string>): World => ({ gh: { tagExists: async (_r: string, t: string) => tags.has(t), tagCommit: async (_r: string, t: string) => tags.get(t) }, packages: { get: async () => undefined } } as any);

describe("tag_exists checks the commit when one is named (#162)", () => {
  const l = new Ledger(tmp());
  it("is met only when the tag points at the expected commit", async () => {
    const tags = new Map([["v0.18.1", "f4ff2143aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"], ["tcontract-kernel-v0.18.1", "b2fcdb7975bbbbbbbbbbbbbbbbbbbbbbbbbbbb"]]);
    // the workspace tag v0.18.1 exists but at another commit: not met
    const wrong = await checkCondition({ type: "tag_exists", repo: "o/r", tag: "v0.18.1", commit: "b2fcdb7975bb" }, world(tags), l);
    expect(wrong.met).toBe(false);
    expect(wrong.note).toMatch(/points at f4ff2143.*not at the expected b2fcdb7975/);
    // the crate's release tag at the approved commit: met
    const right = await checkCondition({ type: "tag_exists", repo: "o/r", tag: "tcontract-kernel-v0.18.1", commit: "b2fcdb7975bb" }, world(tags), l);
    expect(right.met).toBe(true);
    expect(right.evidence).toContain("tcontract-kernel-v0.18.1");
    // without a commit the name alone still decides (unchanged)
    expect((await checkCondition({ type: "tag_exists", repo: "o/r", tag: "v0.18.1" }, world(tags), l)).met).toBe(true);
  });
});
