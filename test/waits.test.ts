import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { benchIdleWaits, FULL_CORE_RECHECK_MS, jobEndedWaits, mergeBenchProbe, packageOf, publishedWaits, readBenchSnapshot, shouldSkipBenchProbe, waitOverWaits, writeBenchSnapshot, BenchSnapshot } from "../src/ledger/waits.js";
import { BENCH_PROBE_COMMAND, parseBenchProbe, probeBenchHost } from "../src/bench.js";
import { tmp } from "./helpers.js";

const ledgerWith = (steps: Array<{ handle?: Record<string, string | string[]>; state?: "waiting" | "needs_owner" }>) => {
  const dir = tmp();
  const l = new Ledger(dir, () => new Date("2027-01-01T00:00:00Z"), { scope: "lead:bench" });
  l.createPlan({ title: "plan", steps: [{ title: "track", kind: "job", done_when: { type: "owner_confirms" } }] }, "lead:bench");
  for (const s of steps) {
    if (s.handle) l.setHandle("p1.1", s.handle, "lead:bench");
    if (s.state === "waiting") l.setState("p1.1", "waiting", { actor: "lead:bench", waiting_on: "measurement job", until: "2099-01-01T00:00:00Z" });
    if (s.state === "needs_owner") l.setState("p1.1", "needs_owner", { actor: "lead:bench", question: "please publish colmat" });
  }
  return l;
};
const now = new Date("2027-01-01T01:00:00Z");
const snap = (o: Partial<BenchSnapshot>): BenchSnapshot => ({ at: "2027-01-01T00:58:00Z", ok: true, jobs: {}, ended: {}, ...o });

describe("the program checks what a waiting step waits for (#279)", () => {
  it("reports a measurement job that left the queue, and one that can never start; silent while it runs", () => {
    const l = ledgerWith([{ handle: { jobs: ["101", "102"] }, state: "waiting" }]);
    expect(jobEndedWaits(l, snap({ jobs: { 101: { state: "pending", seenAt: "x" }, 102: { state: "running", seenAt: "x" } } }), now)).toEqual([]);
    const ended = jobEndedWaits(l, snap({ ended: { 101: { lastSeen: "t1", firstMissed: "t2" }, 102: { lastSeen: "t1", firstMissed: "t2" } } }), now);
    expect(ended).toHaveLength(1);
    expect(ended[0].kind).toBe("job_ended");
    expect(ended[0].detail).toMatch(/101.*left the queue.*102.*left the queue/);
    const never = jobEndedWaits(l, snap({ jobs: { 101: { state: "pending", reason: "DependencyNeverSatisfied", seenAt: "x" }, 102: { state: "running", seenAt: "x" } } }), now);
    expect(never).toHaveLength(1);
    expect(never[0].detail).toMatch(/101: can never start/);
    // an unreadable host is unknown and wakes nobody
    expect(jobEndedWaits(l, snap({ ok: false, error: "timeout" }), now)).toEqual([]);
    expect(jobEndedWaits(l, undefined, now)).toEqual([]);
    // an id never seen is unknown, not ended
    expect(jobEndedWaits(l, snap({}), now)).toEqual([]);
  });

  it("reports a published crate@version, and closes a needs_owner step for it", async () => {
    const yes = { published: async () => true };
    const no = { published: async () => false };
    const l1 = ledgerWith([{ handle: { package: "colmat@0.37.2" }, state: "waiting" }]);
    const r1 = await publishedWaits(l1, yes, now);
    expect(r1.findings).toHaveLength(1);
    expect(r1.findings[0].detail).toMatch(/colmat 0\.37\.2 is on crates\.io/);
    expect((await publishedWaits(l1, no, now)).findings).toEqual([]);
    expect((await publishedWaits(l1, { published: async () => { throw new Error("offline"); } }, now)).findings).toEqual([]);
    const l2 = ledgerWith([{ handle: { package: "colmat@0.37.2" }, state: "needs_owner" }]);
    const r2 = await publishedWaits(l2, yes, now);
    expect(r2.findings).toEqual([]);
    expect(r2.settled).toHaveLength(1);
    expect(l2.step("p1.1")!.state).toBe("done");
    expect(l2.doneEvidence("p1.1")).toMatch(/colmar|colmat 0\.37\.2 is on crates\.io/);
    const l3 = ledgerWith([{ handle: { package: "colmat@0.37.2" }, state: "needs_owner" }]);
    expect((await publishedWaits(l3, no, now)).settled).toEqual([]);
    expect(l3.step("p1.1")!.state).toBe("needs_owner");
  });

  it("warns both the waiting lead and the measurement lead when the bench has been empty for ten minutes", () => {
    const waiter = ledgerWith([{ handle: { jobs: ["101"] }, state: "waiting" }]);
    const bench = ledgerWith([]);
    const views = [{ scope: "lead:koushi", steps: () => waiter.steps() }, { scope: "lead:bench", steps: () => bench.steps() }];
    const empty = snap({ emptySince: "2027-01-01T00:45:00Z", at: "2027-01-01T00:58:00Z" });
    const k = benchIdleWaits("lead:koushi", views, empty, { lead: "bench" }, now);
    expect(k).toHaveLength(1);
    expect(k[0].kind).toBe("bench_idle");
    expect(k[0].detail).toMatch(/empty since 2027-01-01T00:45:00Z/);
    const b = benchIdleWaits("lead:bench", views, empty, { lead: "bench" }, now);
    expect(b).toHaveLength(1);
    expect(b[0].detail).toMatch(/lead koushi p1\.1/);
    expect(b[0].key).toContain("lead:koushi");
    // empty for under ten minutes, or a busy queue, or an unreadable host: nothing
    expect(benchIdleWaits("lead:koushi", views, snap({ emptySince: "2027-01-01T00:55:00Z" }), { lead: "bench" }, now)).toEqual([]);
    expect(benchIdleWaits("lead:koushi", views, snap({ jobs: { 101: { state: "running", seenAt: "x" } } }), { lead: "bench" }, now)).toEqual([]);
    expect(benchIdleWaits("lead:koushi", views, snap({ ok: false }), { lead: "bench" }, now)).toEqual([]);
    // the unrelated lead is not woken
    expect(benchIdleWaits("lead:hpc", views, empty, { lead: "bench" }, now)).toEqual([]);
  });

  it("skips the probe while a full-core job runs, but not for ever (every job on evo2 is exclusive)", () => {
    const now = new Date("2027-01-01T01:00:00Z");
    const full = mergeBenchProbe(undefined, { ok: true, jobs: { 1: { state: "running", cpus: 16, seenAt: now.toISOString() } }, cores: 16 }, "evo2", now);
    expect(shouldSkipBenchProbe(full, new Date(now.getTime() + 60_000))).toBe(true);
    expect(shouldSkipBenchProbe(full, new Date(now.getTime() + FULL_CORE_RECHECK_MS + 1))).toBe(false); // stale: probe again
    const small = mergeBenchProbe(undefined, { ok: true, jobs: { 1: { state: "running", cpus: 1, seenAt: now.toISOString() } }, cores: 16 }, "evo2", now);
    expect(shouldSkipBenchProbe(small, new Date(now.getTime() + 60_000))).toBe(false);
    expect(shouldSkipBenchProbe(undefined, now)).toBe(false);
    const unknown = mergeBenchProbe(full, { ok: false, error: "x" }, "evo2", now);
    expect(shouldSkipBenchProbe(unknown, new Date(now.getTime() + 60_000))).toBe(false);
  });

  it("folds probes into one shared snapshot: ended jobs, the empty timer, and a failed reading as unknown", () => {
    const t0 = new Date("2027-01-01T00:00:00Z");
    const s1 = mergeBenchProbe(undefined, { ok: true, jobs: { 1: { state: "running", cpus: 8, seenAt: t0.toISOString() } }, cores: 16 }, "evo2", t0);
    expect(s1.ok).toBe(true);
    expect(s1.emptySince).toBeUndefined();
    const s2 = mergeBenchProbe(s1, { ok: true, jobs: {}, cores: 16 }, "evo2", new Date("2027-01-01T00:10:00Z"));
    expect(Object.keys(s2.jobs)).toEqual([]);
    expect(s2.ended["1"]).toMatchObject({ lastSeen: t0.toISOString(), firstMissed: "2027-01-01T00:10:00.000Z" });
    expect(s2.emptySince).toBe("2027-01-01T00:10:00.000Z");
    const s3 = mergeBenchProbe(s2, { ok: true, jobs: {}, cores: 16 }, "evo2", new Date("2027-01-01T00:20:00Z"));
    expect(s3.emptySince).toBe("2027-01-01T00:10:00.000Z");
    const s4 = mergeBenchProbe(s3, { ok: false, error: "ssh: no route" }, "evo2", new Date("2027-01-01T00:30:00Z"));
    expect(s4.ok).toBe(false);
    expect(s4.at).toBe("2027-01-01T00:20:00.000Z"); // the last good reading's time
    expect(s4.jobs).toEqual({});
    const s5 = mergeBenchProbe(s4, { ok: true, jobs: { 2: { state: "pending", seenAt: "x" } }, cores: 16 }, "evo2", new Date("2027-01-01T00:40:00Z"));
    expect(s5.ok).toBe(true);
    expect(s5.emptySince).toBeUndefined();
    const dir = tmp();
    writeBenchSnapshot(dir, s5);
    expect(readBenchSnapshot(dir)).toEqual(s5);
    expect(packageOf(ledgerWith([{ handle: { package: "x@1.2.3" } }]).step("p1.1")!)).toEqual({ crate: "x", version: "1.2.3" });
  });

  it("parses a squeue reading and treats an ssh failure as unknown", async () => {
    const out = "101|PENDING|DependencyNeverSatisfied|1|bench-p226\n102|RUNNING|(null)|16|bench-cells\n---\n16\n";
    const p = parseBenchProbe(out, now);
    expect(p.ok).toBe(true);
    expect(p.cores).toBe(16);
    expect(p.jobs!["101"]).toMatchObject({ state: "pending", reason: "DependencyNeverSatisfied", cpus: 1, name: "bench-p226" });
    expect(p.jobs!["102"]).toMatchObject({ state: "running", cpus: 16 });
    expect(p.jobs!["102"].reason).toBeUndefined();
    // squeue prints "None" for a running job's reason and name: not a reason
    const none = parseBenchProbe("103|RUNNING|None|16|None\n---\n16\n", now);
    expect(none.jobs!["103"].reason).toBeUndefined();
    expect(none.jobs!["103"].name).toBeUndefined();
    const down = await probeBenchHost("evo2_vpn", now, async () => { throw new Error("ssh: connect to host: No route to host"); });
    expect(down.ok).toBe(false);
    expect(down.error).toMatch(/No route to host/);
    const got = await probeBenchHost("evo2_vpn", now, async (_h, cmd) => { expect(cmd).toBe(BENCH_PROBE_COMMAND); expect(cmd).toContain("nproc --all"); return "---\n8\n"; });
    expect(got).toMatchObject({ ok: true, cores: 8, jobs: {} });
  });
});

describe("a wait that is over although its date has not come (#332)", () => {
  const mk = (o: { on: string; after?: string[]; onPr?: { repo: string; pr: number }; onIssue?: { repo: string; issue: number }; until?: string; extra?: any[] }) => {
    const dir = tmp();
    const l = new Ledger(dir, () => new Date("2027-01-01T00:00:00Z"), { scope: "lead:demo" });
    l.createPlan({ title: "plan", steps: [{ title: "track", kind: "job", done_when: { type: "owner_confirms" } }, ...(o.extra ?? [])] }, "lead:demo");
    l.setState("p1.1", "waiting", { actor: "lead:demo", waiting_on: o.on, until: o.until ?? "2099-01-01T00:00:00Z", ...(o.onPr ? { on_pr: o.onPr } : {}), ...(o.onIssue ? { on_issue: o.onIssue } : {}) });
    // the since recorded by setState is the ledger clock: 2027-01-01T00:00:00Z
    return l;
  };
  const gh = (o: { pr?: any; issue?: any; prThrows?: boolean }): any => ({
    pr: async () => { if (o.prThrows || o.pr === undefined) throw new Error("no pr"); return o.pr; },
    issue: async () => { if (o.issue === undefined) throw new Error("no issue"); return o.issue; },
  });
  it("reports a PR merged after the wait began, and not one merged before it", async () => {
    const l = mk({ on: "waiting on strided-rs#666 merged" });
    const merged = { state: "merged", mergedAt: "2027-01-01T01:00:00Z", updatedAt: "2027-01-01T01:00:00Z" };
    const one = await waitOverWaits(l, gh({ pr: merged }), ["tensor4all/strided-rs"], now);
    expect(one).toHaveLength(1);
    expect(one[0].kind).toBe("wait_over");
    expect(one[0].detail).toMatch(/PR tensor4all\/strided-rs#666 merged at 2027-01-01T01:00:00Z/);
    // merged before the wait began (since 2027-01-01T00:00:00Z): no finding
    const before = await waitOverWaits(l, gh({ pr: { ...merged, mergedAt: "2026-12-31T22:00:00Z" } }), ["tensor4all/strided-rs"], now);
    expect(before).toEqual([]);
    // still open: no finding
    expect(await waitOverWaits(l, gh({ pr: { state: "open", updatedAt: "2027-01-01T02:00:00Z" } }), ["tensor4all/strided-rs"], now)).toEqual([]);
    // unreadable: unknown, no finding
    expect(await waitOverWaits(l, gh({ prThrows: true }), ["tensor4all/strided-rs"], now)).toEqual([]);
    expect(await waitOverWaits(l, undefined, ["tensor4all/strided-rs"], now)).toEqual([]);
  });
  it("reports an issue closed after the wait began, and every after done; a wait on a person gives none", async () => {
    const l = mk({ on: "waiting on the release", onIssue: { repo: "org/repo", issue: 7 } });
    const iss = { state: "closed", completed: true, closedAt: "2027-01-01T03:00:00Z", updatedAt: "2027-01-01T03:00:00Z" };
    const one = await waitOverWaits(l, gh({ issue: iss }), ["org/repo"], now);
    expect(one).toHaveLength(1);
    expect(one[0].detail).toMatch(/issue org\/repo#7 closed \(completed at 2027-01-01T03:00:00Z\)/);
    // a wait on a person: no number, no target, no finding before its date
    const p = mk({ on: "the owner's answer about the release" });
    expect(await waitOverWaits(p, gh({ pr: { state: "merged", mergedAt: "2027-01-01T01:00:00Z" } }), ["org/repo"], now)).toEqual([]);
    // every step in after is done: one finding
    const a = new Ledger(tmp(), () => new Date("2027-01-01T00:00:00Z"), { scope: "lead:demo" });
    a.createPlan({ title: "plan", steps: [
      { key: "a", title: "first", kind: "job", done_when: { type: "owner_confirms" } },
      { title: "second", kind: "job", done_when: { type: "owner_confirms" }, after: ["a"] },
    ] }, "lead:demo");
    a.setState("p1.2", "waiting", { actor: "lead:demo", waiting_on: "the other step", until: "2099-01-01T00:00:00Z" });
    expect(await waitOverWaits(a, gh({}), ["org/repo"], now)).toEqual([]); // p1.1 is still open
    a.setState("p1.1", "done", { actor: "program", evidence: "t" });
    const f = await waitOverWaits(a, gh({}), ["org/repo"], now);
    expect(f).toHaveLength(1);
    expect(f[0].detail).toMatch(/every step in after is done \(p1\.1\)/);
    // the wait is not changed by the finding
    expect(a.step("p1.2")!.state).toBe("waiting");
  });
});
