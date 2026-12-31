import { describe, expect, it } from "vitest";
import { GhCli } from "../src/github.js";
import { OwnRepoMerger } from "../src/merge.js";
import { FakeGh } from "./helpers.js";

describe("OwnRepoMerger: own repository, then GitHub's rules decide", () => {
  const make = () => { const gh = new FakeGh(); return { gh, m: new OwnRepoMerger({ repos: ["org/own"], gh }) }; };

  it("refuses a repository that is not the lead's own, and does not touch GitHub", async () => {
    const { gh, m } = make();
    await expect(m.merge({ repo: "org/upstream", pr: 1 })).rejects.toThrow(/not one of your own repositories/);
    expect(gh.merges).toEqual([]);
  });

  it("returns a GitHub refusal to the caller with its reason intact", async () => {
    const { gh, m } = make();
    gh.mergeRefusal = "Pull request is not mergeable: the base branch policy prohibits the merge. 1 of 1 required status check is expected.";
    await expect(m.merge({ repo: "org/own", pr: 7 })).rejects.toThrow(gh.mergeRefusal);
  });

  it("forces no method: the repository's default is used", async () => {
    const { gh, m } = make();
    for (const method of ["rebase", "merge"] as const) {
      gh.method = method;
      await m.merge({ repo: "org/own", pr: 3 });
    }
    expect(gh.merges.map((x) => x.method)).toEqual(["rebase", "merge"]);
  });
});

describe("GhCli merge (injected runner)", () => {
  it("runs gh pr merge with the repository's method and surfaces gh's stderr verbatim", async () => {
    const calls: string[][] = [];
    const ok = new GhCli(1000, async (a) => { calls.push(a); return JSON.stringify({ data: { repository: { viewerDefaultMergeMethod: "SQUASH" } } }); });
    expect(await ok.defaultMergeMethod("org/own")).toBe("squash");
    await ok.mergePr("org/own", 5, "squash");
    expect(calls[1]).toEqual(["pr", "merge", "5", "-R", "org/own", "--squash"]);
    const refuse = new GhCli(1000, async () => { throw Object.assign(new Error("Command failed: gh pr merge"), { stderr: "X Pull request #5 is not mergeable: required review missing\n" }); });
    await expect(refuse.mergePr("org/own", 5, "squash")).rejects.toThrow("X Pull request #5 is not mergeable: required review missing");
  });
});

describe("a merge refused by a branch policy", () => {
  it("is queued for auto-merge, because the refusal may clear by itself", async () => {
    const calls: string[][] = [];
    const gh = {
      repos: ["org/repo"],
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { calls.push(["merge"]); return { queued: true, why: "base branch policy prohibits the merge" }; },
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    const out = await m.merge({ repo: "org/repo", pr: 7 });
    expect(out).toContain("queued org/repo#7 for auto-merge");
  });
});

describe("a head the default merge method cannot take (#50, #51)", () => {
  it("falls back to squash, and says which method landed", async () => {
    const tried: string[] = [];
    const gh = {
      defaultMergeMethod: async () => "rebase" as const,
      mergePr: async () => { tried.push("rebase"); return { queued: false, method: "squash" }; },
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    expect(await m.merge({ repo: "org/repo", pr: 9 })).toContain("merged org/repo#9 by squash");
  });
});

describe("a policy refusal (#68)", () => {
  it("names the required context that blocks", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ requiredChecks: ["rustfmt", "verdict at head"], requiredApprovals: 0, conversationResolution: false }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [{ name: "rustfmt", bucket: "pass" }, { name: "CI GPU gate", bucket: "pending" }],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/rustfmt: success[\s\S]*verdict at head: absent/);
  });
});

describe("a policy refusal when every listed requirement is met (#81)", () => {
  it("says the cause is not identified instead of printing nothing", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ requiredChecks: ["rustfmt"], requiredApprovals: 0, conversationResolution: false }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [{ name: "rustfmt", bucket: "pass" }],
      commitStatuses: async () => [],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/every required context is green/);
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/not identified here/);
  });
});

describe("a refusal that names nothing (#83)", () => {
  it("adds GitHub's REST answer, which says what it refused", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ requiredChecks: ["rustfmt"], requiredApprovals: 0, conversationResolution: false }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [{ name: "rustfmt", bucket: "pass" }],
      commitStatuses: async () => [],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/base branch policy prohibits/);
    await expect(m.merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/every required context is green/);
  });
});


describe("a required status the protection read did not list (#212)", () => {
  it("names the failing context and says the protection could not be read, instead of 'no requirements'", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ protected: false, requiredChecks: [], requiredApprovals: 0, conversationResolution: false, error: "protection read failed: gh: Resource not accessible by integration (HTTP 403)" }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [],
      commitStatuses: async () => [{ name: "verdict at head", bucket: "fail" }],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    const err = await m.merge({ repo: "org/repo", pr: 9 }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/branch protection could not be read completely \(protection read failed: .*403\)/);
    expect(err).toMatch(/contexts not green at this head .*verdict at head: FAILURE/);
    expect(err).toMatch(/returned no required contexts/);
    expect(err).not.toMatch(/every required context is green/);
  });

  it("does not conclude every requirement is met when the protection returned no required contexts", async () => {
    const gh = {
      defaultMergeMethod: async () => "squash" as const,
      mergePr: async () => { throw new Error("X Pull request is not mergeable: the base branch policy prohibits the merge."); },
      protection: async () => ({ protected: true, requiredChecks: [], requiredApprovals: 0, conversationResolution: false }),
      pr: async () => ({ headSha: "abcdef1234" }),
      prChecks: async () => [],
      commitStatuses: async () => [],
    };
    const m = new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any });
    const err = await m.merge({ repo: "org/repo", pr: 9 }).then(() => "", (e: Error) => e.message);
    expect(err).toMatch(/returned no required contexts/);
    expect(err).not.toMatch(/every required context is green/);
  });
});

describe("auto-merge and the head (#293)", () => {
  const POLICY = "X Pull request #5 is not mergeable: the base branch policy prohibits the merge.";
  const CONFLICT = "X Pull request #5 is not mergeable: the merge commit cannot be cleanly created (merge conflict).";
  const HEAD = "0bc1293610f918da260d1c15916cb94f1a21d7f0";
  /** A runner that refuses the plain merge with `why`, answers the reads, and accepts `--auto`. */
  const cli = (why: string, rest?: () => string) => {
    const calls: string[][] = [];
    const gh = new GhCli(1000, async (a) => {
      calls.push(a);
      if (a[0] === "pr" && a.includes("--auto")) return "";
      if (a[0] === "pr") throw Object.assign(new Error("Command failed"), { stderr: why });
      if (a.includes("graphql")) return JSON.stringify({ data: { repository: { viewerDefaultMergeMethod: "SQUASH" } } });
      if (rest) return rest();
      throw Object.assign(new Error("Command failed"), { stderr: "HTTP 405" });
    });
    return { gh, calls, armed: () => calls.filter((c) => c.includes("--auto")) };
  };

  it("arms auto-merge for a policy refusal only when the caller allows it, bound to the head", async () => {
    const yes = cli(POLICY);
    expect(await yes.gh.mergePr("org/own", 5, "squash", { head: HEAD, auto: true })).toMatchObject({ queued: true });
    expect(yes.armed()).toEqual([["pr", "merge", "5", "-R", "org/own", "--squash", "--auto", "--match-head-commit", HEAD]]);
    for (const o of [undefined, { head: HEAD }, { head: HEAD, auto: false }]) {
      const no = cli(POLICY);
      await expect(no.gh.mergePr("org/own", 5, "squash", o)).rejects.toThrow(/base branch policy/);
      expect(no.armed()).toEqual([]);
    }
  });

  it("never arms auto-merge for a conflict", async () => {
    const { gh, armed } = cli(CONFLICT);
    await expect(gh.mergePr("org/own", 5, "squash", { head: HEAD, auto: true })).rejects.toThrow(/cannot be cleanly created/);
    expect(armed()).toEqual([]);
  });

  it("names the checked head in every merge call", async () => {
    const { gh, calls } = cli(CONFLICT);
    await gh.mergePr("org/own", 5, "squash", { head: HEAD }).catch(() => {});
    const merges = calls.filter((c) => c[0] === "pr");
    expect(merges.length).toBeGreaterThan(1); // the default method, then the fallbacks
    for (const c of merges) expect(c.slice(-2)).toEqual(["--match-head-commit", HEAD]);
  });

  it("allows auto-merge only where the branch requires the verdict at the head", async () => {
    const seen: any[] = [];
    const run = async (protection: any) => {
      const gh = { defaultMergeMethod: async () => "squash" as const, mergePr: async (_r: string, _n: number, _m: string, o: any) => { seen.push(o); }, ...(protection ? { protection } : {}) };
      await new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any }).merge({ repo: "org/repo", pr: 9, head: HEAD });
      return seen.pop();
    };
    expect(await run(async () => ({ requiredChecks: ["test", "verdict at head"] }))).toEqual({ head: HEAD, auto: true });
    expect(await run(async () => ({ requiredChecks: ["test"] }))).toEqual({ head: HEAD, auto: false });
    expect(await run(async () => { throw new Error("403"); })).toEqual({ head: HEAD, auto: false });
    expect(await run(undefined)).toEqual({ head: HEAD, auto: false });
  });

  it("tells the lead that nothing was armed", async () => {
    const gh = { defaultMergeMethod: async () => "squash" as const, mergePr: async () => { throw new Error(POLICY); }, protection: async () => ({ requiredChecks: ["test"], requiredApprovals: 0 }), pr: async () => ({ headSha: HEAD }) };
    await expect(new OwnRepoMerger({ repos: ["org/repo"], gh: gh as any }).merge({ repo: "org/repo", pr: 9 })).rejects.toThrow(/Nothing was armed/);
  });
});

describe("#325 the caller's merge method is used as given", () => {
  it("a chosen method reaches GitHub and is not traded for another when refused", async () => {
    const gh = new FakeGh();
    const m = new OwnRepoMerger({ repos: ["org/own"], gh });
    await m.merge({ repo: "org/own", pr: 3, method: "merge" });
    expect(gh.merges).toEqual([{ repo: "org/own", n: 3, method: "merge" }]);
    const calls: string[][] = [];
    const runner = async (a: string[]) => {
      calls.push(a);
      if (a.includes("--squash")) throw Object.assign(new Error("Command failed: gh pr merge"), { stderr: "X Pull request #5 is not mergeable: this branch can't be rebased\n" });
      return "";
    };
    const g = new GhCli(1000, runner);
    await expect(g.mergePr("org/own", 5, "squash", { noFallback: true })).rejects.toThrow(/can't be rebased/);
    expect(calls.some((a) => a.includes("--merge"))).toBe(false);
    // without a chosen method the old fallback stands (GitHub refused the repository's default for this head)
    const r = await g.mergePr("org/own", 5, "squash");
    expect((r as any).method).toBe("merge");
  });
});
