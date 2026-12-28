import { expect, it, vi } from "vitest";
import { GhCli } from "../src/github.js";
import { observationReads, readOnce } from "../src/read-cache.js";
import { Ledger } from "../src/ledger/ledger.js";
import { waitsForCI } from "../src/ledger/derive.js";
import { stallCheck, StallDeduper, type StallItem } from "../src/ledger/stall.js";
import { liveItems } from "../src/run.js";
import { Memory } from "../src/memory.js";
import { FakeGh, pr, tmp } from "./helpers.js";

const repo = "org/repo",
  sha = "a".repeat(40),
  other = "b".repeat(40);
const now = new Date("2026-12-28T00:00:00Z"),
  actor = "lead:demo",
  id = "p1.1";
const th = { activeSilentHours: 6, prReadyHours: 6, ciRedHours: 1, instructionMinutes: 10, questionHours: 3 };

it("coalesces a pending read but evicts failures and separates keys", async () => {
  let n = 0;
  const get = readOnce(async (_repo: string, _pr: number) => {
    if (++n === 1) throw Error("unavailable");
    return n;
  });
  const cold = get(repo, 1);
  expect(get(repo, 1)).toBe(cold);
  await expect(cold).rejects.toThrow("unavailable");
  expect(await get(repo, 1)).toBe(2);
  expect(await get(repo, 1)).toBe(2);
  expect(await get(repo, 2)).toBe(3);
  expect(await get("other/repo", 1)).toBe(4);
});

it("shares GhCli's nested reads, scopes them to the pass and keeps raw clients fresh", async () => {
  const paths: string[] = [];
  const gh = new GhCli(1000, async (args) => {
    paths.push(args[1]);
    if (args[1] === "repos/org/repo/pulls/1") return JSON.stringify({ number: 1, state: "open", head: { sha } });
    if (args[1]?.includes("/reviews")) return "[]";
    return "{}";
  });
  const tick = observationReads(gh);
  await Promise.all([tick.pr(repo, 1), tick.pr(repo, 1), tick.prChecks!(repo, sha), tick.commitStatuses!(repo, sha)]);
  const count = (suffix: string) => paths.filter((p) => p.includes(suffix)).length;
  expect(count("/check-runs")).toBe(1);
  expect(count("/status")).toBe(1);
  await observationReads(gh).pr(repo, 1);
  await gh.pr(repo, 1);
  expect(count("/check-runs")).toBe(3);
  expect(count("/status")).toBe(3);
  expect("comment" in tick).toBe(false);
});

function fixture(state: "active" | "needs_owner" = "needs_owner") {
  const l = new Ledger(tmp(), () => now, { scope: actor });
  const memory = new Memory(tmp(), () => now);
  memory.init();
  const gh = new FakeGh();
  const pull = pr({
    headSha: sha,
    checks: "pending",
    reviewDecision: "APPROVED",
    updatedAt: now.toISOString(),
  });
  gh.prs.set(1, pull);
  l.createPlan(
    {
      title: "plan",
      steps: [
        {
          title: "merge",
          kind: "pr",
          handle: { repo, pr: 1 },
          done_when: { type: "pr_merged", repo, pr: 1 },
        },
      ],
    },
    actor,
  );
  l.setState(id, state, { actor, question: "Release?" });
  if (state === "needs_owner") l.recordQuestion(id, { event: "$q", at: now.toISOString() }, actor);
  const world = { gh, gate: async () => 1, packages: { published: async () => false } };
  const scan = async () => (await stallCheck(l, world, memory, th, now)).stalled;
  return { gh, l, pull, scan };
}
const row = (name: string, bucket: string) => ({ name, bucket, state: bucket, link: "" });

it("does not turn a missing or unreadable required check into pass or failure", async () => {
  const { l, gh, scan } = fixture();
  Object.assign(gh, {
    protection: async () => ({ requiredChecks: ["x"] }),
    prChecks: async () => {
      throw Error("unavailable");
    },
  });
  expect(await scan()).toHaveLength(0);
  expect(l.observed.get(id)?.pr).toMatchObject({
    requiredUnknown: ["x"],
    requiredRed: [],
    requiredGreen: [],
  });
  gh.statusesByRef.set(sha, [row("x", "fail")]);
  expect(await scan()).toMatchObject([{ kind: "ci_red" }]);
});

it("ignores reordering, wakes on a new head and detects recurrence after recovery", async () => {
  const { gh, pull, scan } = fixture();
  const names = ["x", "y"];
  let bucket = "fail";
  Object.assign(gh, {
    protection: async () => ({ requiredChecks: names }),
    prChecks: async () => names.map((n) => row(n, bucket)),
  });
  const cache = new StallDeduper();
  const tick = async () => cache.fresh(await scan(), now.getTime()).length;
  expect(await tick()).toBe(1);
  names.reverse();
  expect(await tick()).toBe(0);
  pull.headSha = other;
  expect(await tick()).toBe(1);
  bucket = "pass";
  expect(await tick()).toBe(0);
  bucket = "fail";
  expect(await tick()).toBe(1);
});

it("does not use a stale PR, prior-head review or conflicting merge to hide work", async () => {
  const { l, gh, pull, scan } = fixture("active");
  const wait = async () => {
    await scan();
    return waitsForCI(l.step(id)!, l.observed.get(id));
  };
  expect(await wait()).toBe(true);
  pull.reviews = [{ author: "reviewer", state: "APPROVED", commit: sha, at: now.toISOString() }];
  pull.headSha = other;
  expect(await wait()).toBe(false);
  pull.headSha = sha;
  pull.mergeable = "CONFLICTING";
  expect(await wait()).toBe(false);
  pull.mergeable = "MERGEABLE";
  expect(await wait()).toBe(true);
  vi.spyOn(gh, "pr").mockRejectedValue(new Error("unavailable"));
  expect(await wait()).toBe(false);
});

it("drops only obsolete members of a mixed batch, preserving new owner messages", () => {
  const { l } = fixture();
  const cache = new StallDeduper();
  const items: StallItem[] = [
    { kind: "owner_question", id, key: "q", detail: "question" },
    { kind: "instruction_without_task", id: "$event", key: "i", detail: "instruction" },
  ];
  const live = cache.current(l, cache.fresh(items, 1));
  expect(live()).toHaveLength(2);
  l.setState(id, "done", { actor: "program", evidence: "settled" });
  expect(live()).toEqual([items[1]]);
  const refresh = () =>
    live()
      .map((x) => x.detail)
      .join("\n");
  cache.fresh([], 2);
  cache.fresh([items[1]], 3);
  expect(live()).toEqual([]); // recurrence must not revive a held callback
  const owner = { kind: "owner", text: "new request" } as const;
  expect(liveItems([{ kind: "stall", text: "old", refresh }, owner])).toEqual([owner]);
});

it("invalidates an in-flight reminder when the same step asks a different question", () => {
  const { l } = fixture();
  const cache = new StallDeduper();
  const items: StallItem[] = [{ kind: "owner_question", id, key: "q", detail: "old question" }];
  const live = cache.current(l, cache.fresh(items, 1));
  l.recordQuestion(id, { event: "$replacement", at: now.toISOString() }, actor);
  expect(live()).toEqual([]);
});

it("invalidates an old deadline without suppressing the next reminder", () => {
  const { l } = fixture();
  const cache = new StallDeduper();
  const set = (m: number) =>
    l.setState(id, "waiting", {
      actor,
      waiting_on: "CI",
      until: new Date(now.getTime() + m * 60000).toISOString(),
    });
  set(20);
  const item: StallItem = { kind: "until_passed", id, key: "due-20", detail: "due" };
  const live = cache.current(l, cache.fresh([item], 1));
  expect(live()).toHaveLength(1);
  set(40);
  expect(live()).toHaveLength(0);
  expect(cache.fresh([{ ...item, key: "due-40" }], 2)).toHaveLength(1);
});

it("keeps a known required failure even when another policy source is inaccessible", async () => {
  const { gh, pull, scan } = fixture();
  pull.base = "main";
  Object.assign(gh, {
    protection: async () => ({ branch: "main", error: "partial", rules: [{ required: ["check"] }] }),
    prChecks: async () => [row("check", "fail")],
  });
  expect(await scan()).toMatchObject([{ kind: "ci_red" }]);
  pull.base = "other";
  expect(await scan()).toEqual([]);
});
