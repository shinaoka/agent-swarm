import { describe, expect, it } from "vitest";
import { ownerMessageAboutStep } from "../src/ledger/ledger.js";

const step = (id: string, done = { type: "owner_confirms" }) => ({ id, title: "t", plan: "p", done_when: done }) as any;

describe("an owner message binds a step only in its lead's section (#306)", () => {
  it("a message that names another lead does not fire on this lead's step of the same number", () => {
    // the real message of 2026-12-28 02:17Z: lead-sparse-ir's p60.1 fired on it, lead-hpc's p60.1 is the work named
    const body = "**For lead-hpc, ab-initio-common-rust-substrate#18 (p60.1): the owner accepts both points.** The Voronoi-neighbour rule becomes the default.";
    expect(ownerMessageAboutStep(body, step("p60.1"), [step("p60.1")], "sparse-ir")).toBe(false);
    expect(ownerMessageAboutStep(body, step("p60.1"), [step("p60.1")], "hpc")).toBe(true);
  });

  it("two leads' sections: each step matches only its own", () => {
    const body = "For lead-hpc, ab-initio-common-rust-substrate#18 (p60.1) is accepted. For lead-sparse-ir, p60.1 waits for the owner.";
    expect(ownerMessageAboutStep(body, step("p60.1"), [step("p60.1")], "hpc")).toBe(true);
    expect(ownerMessageAboutStep(body, step("p60.1"), [step("p60.1")], "sparse-ir")).toBe(true);
    const onlyHpc = "For lead-hpc, ab-initio-common-rust-substrate#18 (p60.1) is accepted.";
    expect(ownerMessageAboutStep(onlyHpc, step("p60.1"), [step("p60.1")], "sparse-ir")).toBe(false);
  });

  it("a message that names no lead keeps the bare step-id match (#207 E)", () => {
    expect(ownerMessageAboutStep("p1.1: colmat 0.37.0 を publish してよい", step("p1.1"), [step("p1.1")], "demo")).toBe(true);
    expect(ownerMessageAboutStep("p1.1: colmat 0.37.0 を publish してよい", step("p1.1"), [step("p1.1")])).toBe(true);
  });
});
