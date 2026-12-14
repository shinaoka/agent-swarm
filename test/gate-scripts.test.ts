import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { githubPrs } from "../src/gates/prs.js";
import { parseGateRef } from "../src/gates/ref.js";
import { makeGateRunner, sha256 } from "../src/gates/run.js";
import { Memory } from "../src/memory.js";
import { FakeGh, pr, tmp } from "./helpers.js";

const NOW = new Date("2026-03-10T12:00:00Z");
const clock = () => NOW;
const H = 3_600_000;
const ago = (h: number) => new Date(NOW.getTime() - h * H).toISOString();

describe("github-prs", () => {
  it("lists only PRs idle for at least N hours, sorted, with a coarse idle bucket and nothing else that moves", async () => {
    const gh = new FakeGh();
    gh.prs.set(7, pr({ number: 7, title: "Late", author: "b", draft: true, reviewDecision: "CHANGES_REQUESTED", checks: "failure", updatedAt: ago(50) }));
    gh.prs.set(3, pr({ number: 3, title: "Old", author: "a", reviewDecision: "APPROVED", updatedAt: ago(30) }));
    gh.prs.set(5, pr({ number: 5, updatedAt: ago(22) }));
    const out = await githubPrs(["--repos", "org/repo", "--idle-hours", "24"], gh, clock);
    expect(out).toBe([
      'PR org/repo#3 "Old" by a review=APPROVED checks=success idle>=24h',
      'PR org/repo#7 "Late" by b draft review=CHANGES_REQUESTED checks=failure idle>=48h',
    ].join("\n") + "\n");
    // an hour later nothing in the text moves (same buckets)
    expect(await githubPrs(["--repos", "org/repo", "--idle-hours", "24"], gh, () => new Date(NOW.getTime() + H))).toBe(out);
  });

  it("prints nothing when no PR is idle, and refuses missing arguments", async () => {
    const gh = new FakeGh();
    gh.prs.set(1, pr({ updatedAt: ago(1) }));
    expect(await githubPrs(["--repos", "org/repo", "--idle-hours", "24"], gh, clock)).toBe("");
    await expect(githubPrs(["--idle-hours", "24"], gh, clock)).rejects.toThrow("--repos");
    await expect(githubPrs(["--repos", "org/repo"], gh, clock)).rejects.toThrow("--idle-hours");
  });
});

describe("gate references", () => {
  const h = "a".repeat(64);
  const c = "b".repeat(40);
  it("parses the four sources", () => {
    expect(parseGateRef("github-prs --repos a/b")).toEqual({ kind: "framework", name: "github-prs", args: ["--repos", "a/b"] });
    expect(parseGateRef(`mine.sh#${h} x`)).toEqual({ kind: "config", name: "mine.sh", args: ["x"], hash: h });
    expect(parseGateRef(`script:s1#${h}`)).toEqual({ kind: "memory", name: "s1", args: [], hash: h });
    expect(parseGateRef(`repo:o/r@${c}:tools/g.sh`)).toEqual({ kind: "repo", repo: "o/r", commit: c, path: "tools/g.sh", args: [] });
  });
  it("refuses what is not pinned or well formed", () => {
    expect(() => parseGateRef("script:s1")).toThrow("pinned by its hash");
    expect(() => parseGateRef("script:s1#abc")).toThrow("sha256");
    expect(() => parseGateRef("repo:o/r@main:x.sh")).toThrow("40-hex commit");
    expect(() => parseGateRef(`repo:o/r@${c}:../x.sh`)).toThrow("not a path inside");
    expect(() => parseGateRef(`github-prs#${h}`)).toThrow("framework gate");
    expect(() => parseGateRef("a/b")).toThrow("not a gate name");
  });
});

function runner(o: { limits?: { timeoutMs: number; maxBytes: number }; repoFile?: (r: string, p: string, ref: string) => Promise<string> } = {}) {
  const configDir = tmp();
  mkdirSync(join(configDir, "gates"));
  const memory = new Memory(tmp(), clock);
  memory.init();
  const scratchRoot = tmp();
  const log: string[] = [];
  const gh = Object.assign(new FakeGh(), o.repoFile ? { repoFile: o.repoFile } : {});
  const run = makeGateRunner(configDir, gh, { memory, clock, scratchRoot, limits: () => o.limits ?? { timeoutMs: 5000, maxBytes: 1024 * 1024 }, log: (l) => log.push(l) });
  const putMemory = (name: string, text: string) => { mkdirSync(memory.path("scripts"), { recursive: true }); writeFileSync(memory.path(`scripts/${name}`), text); return sha256(text); };
  return { run, configDir, memory, scratchRoot, log, putMemory };
}

describe("running scripts", () => {
  it("a memory script runs in an empty scratch directory with stdin closed, which is removed after; the run is logged", async () => {
    const t = runner();
    const text = '#!/bin/sh\necho "args=$*"\nls -A | wc -l | tr -d " "\npwd | sed "s#.*/##"\nif read x; then echo got-input; else echo no-input; fi\n';
    const h = t.putMemory("s1", text);
    const r = await t.run(`script:s1#${h} one two`);
    expect(r).toEqual({ code: 0, out: "args=one two\n0\ncwd\nno-input\n" });
    expect(readdirSync(t.scratchRoot)).toEqual([]);
    expect(t.log).toHaveLength(1);
    expect(t.log[0]).toContain(`script:s1 sha256=${h.slice(0, 12)} args=["one","two"] exit=0`);
  });

  it("a script whose text changed is refused until the job names the new hash", async () => {
    const t = runner();
    const h = t.putMemory("s1", "#!/bin/sh\necho old\n");
    expect((await t.run(`script:s1#${h}`)).out).toBe("old\n");
    const h2 = t.putMemory("s1", "#!/bin/sh\necho new\n");
    const r = await t.run(`script:s1#${h}`);
    expect(r.code).toBe(126);
    expect(r.out).toContain(`has changed (sha256 ${h2}, the job names ${h})`);
    expect((await t.run(`script:s1#${h2}`)).out).toBe("new\n");
    expect((await t.run(`script:missing#${h}`)).code).toBe(127);
  });

  it("a script that runs too long is killed and fails", async () => {
    const t = runner({ limits: { timeoutMs: 200, maxBytes: 1024 } });
    const h = t.putMemory("slow", "#!/bin/sh\nsleep 30\n");
    const r = await t.run(`script:slow#${h}`);
    expect(r).toEqual({ code: 124, out: "timed out after 0.2 s" });
    expect(t.log[0]).toContain("exit=124 (timeout)");
  });

  it("a script that prints more than the cap is killed and fails, not truncated", async () => {
    const t = runner({ limits: { timeoutMs: 5000, maxBytes: 100 } });
    const h = t.putMemory("big", "#!/bin/sh\nyes xxxxxxxxxx\n");
    const r = await t.run(`script:big#${h}`);
    expect(r).toEqual({ code: 125, out: "output over 100 bytes" });
    expect(t.log[0]).toContain("(output)");
  });

  it("a configuration gate runs (hash optional, enforced when given); prepare gets the text on stdin", async () => {
    const t = runner();
    const text = "#!/bin/sh\ntr a-z A-Z\n";
    writeFileSync(join(t.configDir, "gates", "up.sh"), text);
    expect(await t.run("up.sh", { stdin: "hello\n" })).toEqual({ code: 0, out: "HELLO\n" });
    expect((await t.run(`up.sh#${sha256(text)}`, { stdin: "x" })).out).toBe("X");
    expect((await t.run(`up.sh#${"0".repeat(64)}`)).code).toBe(126);
    expect((await t.run("nope.sh")).code).toBe(127);
  });

  it("a repository script is fetched at its commit and run; a wrong hash is refused", async () => {
    const calls: string[] = [];
    const text = "#!/bin/sh\necho from-repo\n";
    const t = runner({ repoFile: async (r, p, ref) => { calls.push(`${r}:${p}@${ref}`); return text; } });
    const c = "c".repeat(40);
    expect(await t.run(`repo:org/repo@${c}:g/x.sh`)).toEqual({ code: 0, out: "from-repo\n" });
    expect(calls).toEqual([`org/repo:g/x.sh@${c}`]);
    expect((await t.run(`repo:org/repo@${c}:g/x.sh#${"0".repeat(64)}`)).code).toBe(126);
    expect((await t.run(`repo:org/repo@${c}:g/x.sh#${sha256(text)}`)).code).toBe(0);
  });

  it("a script cannot see the program's secrets", async () => {
    process.env.AS_TOKEN_TEST_SECRET = "s3cret";
    const t = runner();
    const h = t.putMemory("env", '#!/bin/sh\necho "[${AS_TOKEN_TEST_SECRET}]"\n');
    expect((await t.run(`script:env#${h}`)).out).toBe("[]\n");
    delete process.env.AS_TOKEN_TEST_SECRET;
  });

  it("the framework gates run in-process through the same runner", async () => {
    const t = runner();
    // a new memory starts with a header, not with nothing (#145)
    expect(readFileSync(t.memory.path("MEMORY.md"), "utf8")).toContain("# MEMORY");
    const r = await t.run("github-prs --repos org/repo --idle-hours 24");
    expect(r).toEqual({ code: 0, out: "" });
    expect((await t.run("github-prs")).code).toBe(1);
  });
});
