import { realpathSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renameSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/agentd/main.js";
import { execGit, prepareSlot, PrepareRefused, type Git, stripBuildDirs, GH_WRAPPER, GIT_CREDENTIAL, KILLER_WRAPPER, REVIEW_POST, stripCredentialSections, STEP_PR_HIT_JQ } from "../../src/agentd/prepare.js";
import { parseWorkers } from "../../src/agentd/workers.js";
import { FakeTmux } from "./fake-tmux.js";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
const NOW = new Date("2026-12-01T10:00:00Z");

let tmp: string, home: string, root: string, origins: string, calls: string[][], git: Git;

/** A bare "remote" at <origins>/org/<name>.git with one commit; returns the work clone used to add more. */
function makeRemote(name: string): string {
  const work = join(tmp, "work-" + name);
  mkdirSync(work);
  sh(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "f.txt"), "1\n");
  sh(work, "add", "."); sh(work, "commit", "-qm", "one");
  mkdirSync(join(origins, "org"), { recursive: true });
  sh(tmp, "clone", "-q", "--bare", work, join(origins, "org", `${name}.git`));
  sh(work, "remote", "add", "origin", join(origins, "org", `${name}.git`));
  return work;
}
const urlFor = (repo: string) => join(origins, `${repo}.git`);
const prep = (o: Partial<Parameters<typeof prepareSlot>[0]> = {}) => prepareSlot({ root, slot: "s1", repos: ["org/repo-a"], job: "job-1", git, now: NOW, urlFor, ...o });

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "prep-"));
  home = join(tmp, "home");
  root = join(home, "projects", "workers");
  origins = join(tmp, "origins");
  mkdirSync(root, { recursive: true });
  calls = [];
  git = (args, opts) => { calls.push(args); return execGit(args, opts); };
  makeRemote("repo-a");
});
afterEach(() => {
  // facts are read-only: make them removable
  execFileSync("chmod", ["-R", "u+w", tmp]);
  rmSync(tmp, { recursive: true, force: true });
});

describe("path refusals: nothing is deleted", () => {
  const outside = () => {
    const d = join(tmp, "precious");
    mkdirSync(d);
    writeFileSync(join(d, "keep.txt"), "x");
    return d;
  };
  const intact = (d: string) => expect(readFileSync(join(d, "keep.txt"), "utf8")).toBe("x");

  it.each([
    ["..", "slot_not_a_name"],
    ["../precious", "slot_not_a_name"],
    ["a/b", "slot_not_a_name"],
    ["a\\b", "slot_not_a_name"],
    ["", "bad_slot"],
    ["-rf", "bad_slot"],
  ])("slot %j is refused as %s", (slot, reason) => {
    const d = outside();
    mkdirSync(join(root, "s1"));
    writeFileSync(join(root, "s1", "keep.txt"), "x");
    expect(() => prep({ slot })).toThrowError(expect.objectContaining({ reason }));
    intact(d);
    intact(join(root, "s1"));
    expect(calls).toEqual([]);
  });

  it("an absolute path outside the root is refused, and the directory is intact", () => {
    const d = outside();
    expect(() => prep({ slot: d })).toThrowError(expect.objectContaining({ reason: "slot_not_a_name" }));
    intact(d);
  });

  it("a slot directory that is a symlink is refused and what it points at is intact", () => {
    const d = outside();
    symlinkSync(d, join(root, "s1"));
    expect(() => prep()).toThrowError(expect.objectContaining({ reason: "slot_is_symlink" }));
    intact(d);
    expect(lstatSync(join(root, "s1")).isSymbolicLink()).toBe(true);
  });

  it("a bad repository or job is refused before the slot is touched", () => {
    mkdirSync(join(root, "s1"));
    writeFileSync(join(root, "s1", "keep.txt"), "x");
    expect(() => prep({ repos: ["../evil"] })).toThrowError(expect.objectContaining({ reason: "bad_repo" }));
    expect(() => prep({ repos: [] })).toThrowError(expect.objectContaining({ reason: "no_repos" }));
    expect(() => prep({ job: "../x" })).toThrowError(expect.objectContaining({ reason: "bad_job" }));
    intact(join(root, "s1"));
  });

  it("through agentd the refusal is exit 2 with the reason", async () => {
    const r = await main(["prepare", "..", "--repos", "org/repo-a"], { HOME: home, AGENTD_STATE: join(tmp, "st") }, { workers: () => ({}) });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("slot_not_a_name");
  });
});

describe("what the previous job left", () => {
  const first = () => { prep(); return join(root, "s1", "repo-a"); };

  it.each([
    ["uncommitted changes", (r: string) => writeFileSync(join(r, "new.txt"), "wip")],
    ["stash", (r: string) => { writeFileSync(join(r, "f.txt"), "2\n"); sh(r, "stash"); }],
    ["commits on no remote branch", (r: string) => { writeFileSync(join(r, "f.txt"), "3\n"); sh(r, "commit", "-qam", "local"); }],
  ])("%s: the directory is archived, not deleted", (reason, leave) => {
    const repo = first();
    leave(repo);
    const r = prep({ job: "job-2" });
    const expected = join(root, ".archive", "s1-job-1-2026-12-01");
    expect(r.archived).toMatchObject({ path: expected, previousJob: "job-1", leftovers: [{ dir: "repo-a", reasons: [reason] }] });
    expect(existsSync(join(expected, "repo-a", ".git"))).toBe(true);
    // the work itself is still there
    if (reason === "uncommitted changes") expect(readFileSync(join(expected, "repo-a", "new.txt"), "utf8")).toBe("wip");
    if (reason === "commits on no remote branch") expect(sh(join(expected, "repo-a"), "log", "-1", "--format=%s")).toBe("local");
    // and the slot is fresh
    expect(existsSync(join(root, "s1", "repo-a", "new.txt"))).toBe(false);
    expect(readdirSync(join(root, "s1", "repo-a")).sort()).toContain("f.txt");
  });

  it("ignored build output is not work: a clone that is otherwise clean is dropped, not archived", () => {
    const repo = first();
    writeFileSync(join(repo, ".git", "info", "exclude"), "target/\n");
    mkdirSync(join(repo, "target"));
    writeFileSync(join(repo, "target", "huge.o"), "x");
    const r = prep({ job: "job-2" });
    expect(r.archived).toBeUndefined();
    expect(existsSync(join(root, ".archive")) ? readdirSync(join(root, ".archive")) : []).toEqual([]);
    expect(existsSync(join(root, "s1", "repo-a", "target"))).toBe(false);
  });

  it("build output is cleaned out of a clone that is archived for its work", () => {
    const repo = first();
    writeFileSync(join(repo, ".git", "info", "exclude"), "target/\n");
    mkdirSync(join(repo, "target"));
    writeFileSync(join(repo, "target", "huge.o"), "x");
    writeFileSync(join(repo, "new.txt"), "wip");
    const r = prep({ job: "job-2" });
    expect(r.archived!.leftovers).toEqual([{ dir: "repo-a", reasons: ["uncommitted changes"] }]);
    expect(existsSync(join(r.archived!.path, "repo-a", "new.txt"))).toBe(true);
    expect(existsSync(join(r.archived!.path, "repo-a", "target"))).toBe(false);
  });

  it("archives of this slot older than three days are pruned", () => {
    const archive = join(root, ".archive");
    mkdirSync(archive, { recursive: true });
    const old = join(archive, "s1-job-0-2026-11-30");
    const fresh = join(archive, "s1-job-0-2026-12-01");
    mkdirSync(old); mkdirSync(fresh);
    writeFileSync(join(old, "keep.txt"), "old");
    writeFileSync(join(fresh, "keep.txt"), "fresh");
    // 13 h used to be enough; the window is now three days, so this is 4 days (issue #93: a rescue hand-off can be later)
    const oldTime = new Date(NOW.getTime() - 4 * 24 * 3600_000);
    utimesSync(old, oldTime, oldTime);
    prep();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(fresh, "keep.txt"))).toBe(true);
  });

  it("a second archive on the same day gets a distinct directory", () => {
    writeFileSync(join(first(), "a"), "1");
    const a = prep();
    writeFileSync(join(root, "s1", "repo-a", "b"), "2");
    const b = prep();
    expect(new Set([a.archived!.path, b.archived!.path]).size).toBe(2);
    expect(existsSync(join(a.archived!.path, "repo-a", "a"))).toBe(true);
  });

  it("a stray file that is not a repository is treated as work", () => {
    first();
    writeFileSync(join(root, "s1", "notes.txt"), "mine");
    const r = prep();
    expect(r.archived!.leftovers).toEqual([{ dir: "notes.txt", reasons: ["not a git repository"] }]);
    expect(readFileSync(join(r.archived!.path, "notes.txt"), "utf8")).toBe("mine");
  });

  it("a clean slot is emptied without archiving", () => {
    first();
    const r = prep({ facts: undefined, job: "job-2" });
    expect(r.archived).toBeUndefined();
    expect(existsSync(join(root, ".archive"))).toBe(false);
  });
});

describe("races and reserved directories", () => {
  const precious = () => {
    const d = join(tmp, "precious");
    mkdirSync(d);
    writeFileSync(join(d, "keep.txt"), "x");
    return d;
  };

  it("a slot swapped for a symlink between validation and removal is renamed into .trash and what it pointed at survives", () => {
    prep();
    const out = precious();
    expect(() => prep({
      beforeTrash: () => { renameSync(join(root, "s1"), join(tmp, "moved")); symlinkSync(out, join(root, "s1")); },
    })).toThrow(PrepareRefused);
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("x");
    expect(existsSync(join(root, "s1"))).toBe(false); // the link was moved away, not followed
    expect(readdirSync(join(root, ".trash")).some((n) => n.startsWith("s1-"))).toBe(true);
  });

  it("a slot swapped for a symlink while the leftovers are being checked cannot redirect the delete", () => {
    prep();
    const out = precious();
    let swapped = false;
    const g: Git = (args, opts) => {
      if (!swapped) { swapped = true; symlinkSync(out, join(root, "s1")); }
      return execGit(args, opts);
    };
    // The slot was renamed first, so the symlink lands on a name nobody holds; the new slot cannot be made over it.
    expect(() => prep({ git: g })).toThrow();
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("x");
  });

  it.each([".archive", ".mirrors", ".cache"])("a symlinked %s is refused and nothing moves", (name) => {
    prep();
    writeFileSync(join(root, "s1", "stray"), "mine");
    const out = precious();
    rmSync(join(root, name), { recursive: true, force: true });
    symlinkSync(out, join(root, name));
    expect(() => prep()).toThrow(PrepareRefused);
    expect(readdirSync(out)).toEqual(["keep.txt"]);
    expect(readFileSync(join(root, "s1", "stray"), "utf8")).toBe("mine");
  });

  it("work under .agent is not skipped", () => {
    prep();
    mkdirSync(join(root, "s1", ".agent", "mywork"));
    writeFileSync(join(root, "s1", ".agent", "mywork", "notes"), "mine");
    const r = prep();
    expect(r.archived!.leftovers).toEqual([{ dir: ".agent", reasons: ["not a git repository"] }]);
    expect(readFileSync(join(r.archived!.path, ".agent", "mywork", "notes"), "utf8")).toBe("mine");
  });

  it("an AGENTS.md that is a directory counts as work", () => {
    prep();
    rmSync(join(root, "s1", "AGENTS.md"));
    mkdirSync(join(root, "s1", "AGENTS.md"));
    writeFileSync(join(root, "s1", "AGENTS.md", "n"), "mine");
    expect(prep().archived!.leftovers).toEqual([{ dir: "AGENTS.md", reasons: ["not a git repository"] }]);
  });

  it("a gitignored file in a clean pushed repository is work; target/ is not", () => {
    prep();
    const r = join(root, "s1", "repo-a");
    writeFileSync(join(r, ".gitignore"), "secret\ntarget/\n");
    sh(r, "add", "."); sh(r, "commit", "-qm", "ign"); sh(r, "push", "-q", "origin", "HEAD");
    mkdirSync(join(r, "target")); writeFileSync(join(r, "target", "o"), "b");
    expect(prep().archived).toBeUndefined();
    const r2 = join(root, "s1", "repo-a");
    writeFileSync(join(r2, "secret"), "key");
    const res = prep();
    expect(res.archived!.leftovers).toEqual([{ dir: "repo-a", reasons: ["ignored files"] }]);
    expect(readFileSync(join(res.archived!.path, "repo-a", "secret"), "utf8")).toBe("key");
  });
});

describe("mirror and clone", () => {
  it("creates the mirror when missing and fetches it when present; the clone uses --reference", () => {
    const r1 = prep();
    const mirror = join(root, ".mirrors", "org", "repo-a.git");
    expect(calls.some((a) => a[0] === "clone" && a[1] === "--mirror" && a[2] === urlFor("org/repo-a") && a[3] === mirror)).toBe(true);
    expect(calls.some((a) => a.includes("fetch"))).toBe(false);
    expect(calls).toContainEqual(["clone", "--reference", mirror, urlFor("org/repo-a"), join(root, "s1", "repo-a")]);

    // upstream moves on
    const work = join(tmp, "work-repo-a");
    writeFileSync(join(work, "f.txt"), "new\n");
    sh(work, "commit", "-qam", "two");
    sh(work, "push", "-q", "origin", "main");
    calls.length = 0;
    const r2 = prep();
    expect(calls).toContainEqual(["-C", mirror, "fetch", "--prune", "origin"]);
    expect(calls.some((a) => a[1] === "--mirror")).toBe(false);
    expect(r2.clones[0].sha).not.toBe(r1.clones[0].sha);
    expect(r2.clones).toEqual([{ repo: "org/repo-a", sha: sh(mirror, "rev-parse", "HEAD") }]);
  });

  it("records repository and SHA in the slot's job file", () => {
    const r = prep();
    const j = JSON.parse(readFileSync(join(root, "s1", ".agent", "job.json"), "utf8"));
    expect(j).toMatchObject({ job: "job-1", clones: r.clones });
  });

  it("names each checkout in AGENTS.md, with its directory, so the worker need not look for the repository", () => {
    const r = prep();
    const md = readFileSync(join(root, "s1", "AGENTS.md"), "utf8");
    expect(md).toContain("checked out in this directory");
    expect(md).toContain("`repo-a/` is org/repo-a");
    expect(md).toContain(r.clones[0].sha.slice(0, 12));
    expect(md).toContain("GitHub App installation token");
    expect(md).toContain("gh-preflight");
  });
});

describe("build output", () => {
  it("stays in the worktree: no CARGO_TARGET_DIR is set and no cache is made outside it", async () => {
    const r = prep();
    // cargo's default: <clone>/target, which goes away with the tree (kache shares compiled crates, not target copies).
    // The slot PATH carries .agent/bin first (the slot's own `gh`); no CARGO_TARGET_DIR is set (#158).
    expect(r.env.CARGO_TARGET_DIR).toBeUndefined();
    expect(String(r.env.PATH)).toContain(join(root, "s1", ".agent", "bin"));
    expect(existsSync(join(root, ".cache", "s1"))).toBe(false);

    const tmux = new FakeTmux();
    const workers = parseWorkers(`[kind.envy]\ncommand = ["sh", "-c", "echo target=[${"$"}CARGO_TARGET_DIR]"]\n`);
    const env = { HOME: home, AGENTD_STATE: join(tmp, "st") };
    expect((await main(["spawn", "envy", "--name", "j1", "--cwd", r.dir], env, { run: tmux.run, workers: () => workers })).code).toBe(0);
    await tmux.finished("j1");
    expect(readFileSync(join(tmp, "st/j1/log"), "utf8")).toContain("target=[]");
  });

  it("a directory that is not a slot gets no such variable", async () => {
    const tmux = new FakeTmux();
    const workers = parseWorkers(`[kind.envy]\ncommand = ["sh", "-c", "echo target=[$CARGO_TARGET_DIR]"]\n`);
    const env = { HOME: home, AGENTD_STATE: join(tmp, "st") };
    await main(["spawn", "envy", "--name", "j2", "--cwd", tmp], env, { run: tmux.run, workers: () => workers });
    await tmux.finished("j2");
    expect(readFileSync(join(tmp, "st/j2/log"), "utf8")).toContain("target=[]");
  });
});

describe("shared facts", () => {
  const factsSrc = () => {
    const d = join(tmp, "facts");
    mkdirSync(join(d, "sub"), { recursive: true });
    writeFileSync(join(d, "machines.md"), "m1: 8 cores\n");
    writeFileSync(join(d, "sub", "tools.md"), "gh\n");
    return d;
  };

  it("lands in <slot>/.agent/facts, read-only, and AGENTS.md points at it", () => {
    const r = prep({ facts: factsSrc() });
    const dest = join(root, "s1", ".agent", "facts");
    expect(r.factsDir).toBe(dest);
    expect(readFileSync(join(dest, "machines.md"), "utf8")).toBe("m1: 8 cores\n");
    expect(readFileSync(join(dest, "sub", "tools.md"), "utf8")).toBe("gh\n");
    expect(statSync(join(dest, "machines.md")).mode & 0o222).toBe(0);
    expect(statSync(join(dest, "sub")).mode & 0o222).toBe(0);
    expect(readFileSync(join(root, "s1", "AGENTS.md"), "utf8")).toContain(".agent/facts/");
  });

  it("the next prepare can empty a slot whose facts are read-only", () => {
    prep({ facts: factsSrc() });
    const r = prep({ facts: factsSrc(), job: "job-2" });
    expect(r.archived).toBeUndefined();
    expect(existsSync(join(root, "s1", ".agent", "facts", "machines.md"))).toBe(true);
  });

  it.each([
    ["empty", () => { const d = join(tmp, "empty"); mkdirSync(d); mkdirSync(join(d, "sub")); return d; }],
    ["absent", () => join(tmp, "does-not-exist")],
    ["not given", () => undefined],
  ])("facts %s: no facts directory is made, and AGENTS.md says so", (_n, src) => {
    const r = prep({ facts: src() });
    expect(r.factsDir).toBeNull();
    expect(existsSync(join(root, "s1", ".agent", "facts"))).toBe(false);
    const md = readFileSync(join(root, "s1", "AGENTS.md"), "utf8");
    expect(md).toContain("No cluster facts were provided");
    expect(md).not.toContain("are in `.agent/facts/`");
  });
});

describe("runner config", () => {
  const good = JSON.stringify({ homeserver: "https://h.example", user_id: "@w1:test", access_token: "secret", room_id: "!r:test", thread_root: "$t", lead: "@lead:test", allowed_senders: ["@lead:test"] });

  it("is written to <slot>/.agent/runner.json (runtime data, 0644; the token is elsewhere, #227), and a re-prepare does not count it as work", () => {
    prep({ runner: good });
    const f = join(root, "s1", ".agent", "runner.json");
    expect(readFileSync(f, "utf8")).toBe(good + "\n");
    expect(statSync(f).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(root, "s1", "AGENTS.md"), "utf8")).toContain("final answer of every turn is posted to your lead");
    expect(prep({ runner: good }).archived).toBeUndefined();
  });

  it("a config without a lead is refused before anything is touched", () => {
    mkdirSync(join(root, "s1"));
    writeFileSync(join(root, "s1", "mine"), "x");
    expect(() => prep({ runner: good.replace('"lead"', '"lead_"') })).toThrow(/lead/);
    expect(readFileSync(join(root, "s1", "mine"), "utf8")).toBe("x");
  });

  const env = () => ({ HOME: home, AGENTD_STATE: join(tmp, "st"), AGENTD_GIT_BASE: origins });
  const noWorkers = () => ({});

  it("agentd prepare --runner-config-stdin reads the config from standard input and writes the file (0644; the token goes to the state dir); a bad one is refused (exit 2) before anything is touched", async () => {
    const r = await main(["prepare", "s1", "--repos", "org/repo-a", "--runner-config-stdin"], env(), { workers: noWorkers, stdin: () => good });
    expect(r.code).toBe(0);
    expect(statSync(join(root, "s1", ".agent", "runner.json")).mode & 0o777).toBe(0o644);
    // #227: the token is outside the slot, in agentd's state dir (AGENTD_STATE), 0600
    const secret = join(join(tmp, "st"), "secrets", "s1.json");
    expect(JSON.parse(readFileSync(secret, "utf8"))).toEqual({ access_token: "secret" });
    expect(JSON.parse(readFileSync(join(root, "s1", ".agent", "runner.json"), "utf8"))).toEqual(JSON.parse(good.replace(/,?"access_token":"secret"/, "")));
    for (const bad of ["", "not json", good.replace('"lead"', '"lead_"')]) {
      const r2 = await main(["prepare", "s2", "--repos", "org/repo-a", "--runner-config-stdin"], env(), { workers: noWorkers, stdin: () => bad });
      expect(r2.code).toBe(2);
      expect(r2.stderr).toMatch(/bad_runner_config/);
    }
    expect(existsSync(join(root, "s2"))).toBe(false);
  });

  it("the restricted SSH entry point takes the same input: serve-ssh with the dispatcher's quoted line and the config on stdin", async () => {
    const line = "'prepare' 's3' '--repos' 'org/repo-a' '--runner-config-stdin'";
    const r = await main(["serve-ssh"], { ...env(), SSH_ORIGINAL_COMMAND: line }, { workers: noWorkers, stdin: () => good });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ slot: "s3" });
    expect(statSync(join(root, "s3", ".agent", "runner.json")).mode & 0o777).toBe(0o644);
    // #227: no token in the slot's config; it is in the state dir's secrets
    expect(JSON.parse(readFileSync(join(root, "s3", ".agent", "runner.json"), "utf8")).access_token).toBeUndefined();
    expect(JSON.parse(readFileSync(join(join(tmp, "st"), "secrets", "s3.json"), "utf8")).access_token).toBe("secret");
  });

  it("without the flag, standard input is not read at all", async () => {
    const r = await main(["prepare", "s4", "--repos", "org/repo-a"], env(), { workers: noWorkers, stdin: () => { throw new Error("read"); } });
    expect(r.code).toBe(0);
    expect(existsSync(join(root, "s4", ".agent", "runner.json"))).toBe(false);
  });
});

describe("agentd prepare command", () => {
  it("prints the result as JSON and honours AGENTD_GIT_BASE", async () => {
    const r = await main(["prepare", "s1", "--repos", "org/repo-a", "--job", "job-9"], { HOME: home, AGENTD_STATE: join(tmp, "st"), AGENTD_GIT_BASE: origins }, { workers: () => ({}) });
    expect(r.code).toBe(0);
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ slot: "s1", job: "job-9", dir: join(root, "s1") });
    expect(j.clones[0].repo).toBe("org/repo-a");
  });
  it("PrepareRefused carries its reason", () => {
    expect(new PrepareRefused("x", "y").reason).toBe("x");
  });
});

describe("a prepare prunes only its own slot's archive (#93)", () => {
  it("keeps another slot's archive, and keeps its own for three days", () => {
    // another slot's rescue copy, a day old: it was deleted by a prepare of a different slot
    const other = join(root, ".archive", "s2-job-9-2026-11-30");
    mkdirSync(other, { recursive: true });
    utimesSync(other, new Date("2026-11-30T10:00:00Z"), new Date("2026-11-30T10:00:00Z"));
    // this slot's own, a day old: still inside the three-day window
    const own = join(root, ".archive", "s1-job-8-2026-11-30");
    mkdirSync(own, { recursive: true });
    utimesSync(own, new Date("2026-11-30T10:00:00Z"), new Date("2026-11-30T10:00:00Z"));
    // and one of this slot's that is older than the window: that one goes
    const old = join(root, ".archive", "s1-job-7-2026-11-20");
    mkdirSync(old, { recursive: true });
    utimesSync(old, new Date("2026-11-20T10:00:00Z"), new Date("2026-11-20T10:00:00Z"));

    prep();
    expect(existsSync(other)).toBe(true);
    expect(existsSync(own)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });
});


describe("a repository with no commit yet (#105, #107)", () => {
  it("is prepared rather than refused, and the clone says it is empty", () => {
    // a bare remote with nothing in it
    mkdirSync(join(origins, "org"), { recursive: true });
    sh(tmp, "init", "-q", "--bare", join(origins, "org", "empty.git"));
    const r = prep({ repos: ["org/empty"] });
    expect(r.clones).toMatchObject([{ repo: "org/empty", sha: "", empty: true }]);
  });
});

describe("a driver lock in the slot (#99)", () => {
  it("refuses the prepare while it is fresh, and ignores a stale one", () => {
    mkdirSync(join(root, "s1", ".agent"), { recursive: true });
    writeFileSync(join(root, "s1", ".agent", "lock"), "run_cells.sh for 6 cells\n");
    expect(() => prep()).toThrow(/holds a driver lock/);
    // a day-old lock is a dead driver: the slot is prepared as usual
    const old = new Date(NOW.getTime() - 25 * 3600_000);
    utimesSync(join(root, "s1", ".agent", "lock"), old, old);
    expect(prep()).toMatchObject({ slot: "s1" });
  });
});

describe("the slot's review-post command (#103)", () => {
  it("is installed and executable, and refuses a bad verdict without touching GitHub", () => {
    prep();
    const sh = join(root, "s1", ".agent", "bin", "review-post");
    expect(existsSync(sh)).toBe(true);
    const out = spawnSync("sh", [sh, "org/repo", "1", "LGTM", "/dev/null"], { encoding: "utf8" });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("verdict must be");
  });

  it("puts the full head on the Verdict line, the form the repository's xreview gate reads (#212)", () => {
    prep();
    const script = readFileSync(join(root, "s1", ".agent", "bin", "review-post"), "utf8");
    // the TS template turns the \n into real newlines inside the single-quoted printf format (valid sh)
    expect(script).toContain(`[ -n "$prov" ] && printf '%s\n\n' "$prov"`);
    // the posting path is still there after the guards (the provenance work once dropped it)
    expect(script).toContain('gh pr comment "$pr" -R "$repo" --body-file "$tmp"');
    expect(script).toContain("--body \"Verdict: $token at $head (see the comment above)\"");
    expect(script).toContain(`Verdict: %s at %s`);
  });
});

describe("the standing text of a slot (#135)", () => {
  it("tells the worker not to poll CI, and names the shared GitHub facts", () => {
    // a slot with facts: the line that names `github.md` only appears when the facts are there
    const facts = join(tmp, "facts");
    mkdirSync(facts, { recursive: true });
    writeFileSync(join(facts, "github.md"), "# GitHub");
    prep({ facts });
    const agents = readFileSync(join(root, "s1", "AGENTS.md"), "utf8");
    // the rule is read even when the facts are not
    expect(agents).toContain("Do not poll CI");
    expect(agents).toContain("gh pr checks --watch");
    // and the facts file is named where the rule lives
    expect(agents).toContain(".agent/facts/github.md");
  });
});

describe("a repository whose name starts with a dot (#142)", () => {
  it("is prepared, while a name of dots only is still refused", () => {
    // a real org repository named `.github`: a bare clone at the path the fixture's urlFor builds
    sh(tmp, "init", "-q", "--bare", join(origins, "org", ".github.git"));
    expect(prep({ repos: ["org/.github"] })).toMatchObject({ slot: "s1" });
    // a name of dots only is still a path traversal, not a repository
    expect(() => prep({ repos: ["org/.."] })).toThrow(/must be <owner>\/<repo>/);
    expect(() => prep({ repos: ["org/."] })).toThrow(/must be <owner>\/<repo>/);
  });
});

describe("build output is found by marker, not only by git (#147)", () => {
  it("removes a target/ that carries cargo's marker, and leaves a source directory named target", () => {
    const base = join(tmp, "tree");
    // cargo's build directory: a CACHEDIR.TAG
    mkdirSync(join(base, "repo", "target", "debug"), { recursive: true });
    writeFileSync(join(base, "repo", "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    writeFileSync(join(base, "repo", "target", "debug", "blob.bin"), Buffer.alloc(2048));
    // a *source* directory that happens to be called target: no marker, so it stays
    mkdirSync(join(base, "repo", "docs", "target", "src"), { recursive: true });
    writeFileSync(join(base, "repo", "docs", "target", "src", "main.rs"), "fn main() {}\n");
    // and a node_modules with a package.json
    mkdirSync(join(base, "repo", "node_modules", "x"), { recursive: true });
    writeFileSync(join(base, "repo", "node_modules", "package.json"), "{}");
    const r = stripBuildDirs(base);
    expect(r.removed).toHaveLength(2);
    expect(existsSync(join(base, "repo", "target"))).toBe(false);
    expect(existsSync(join(base, "repo", "node_modules"))).toBe(false);
    expect(existsSync(join(base, "repo", "docs", "target", "src", "main.rs"))).toBe(true);
    expect(r.bytes).toBeGreaterThan(0);
  });
});

describe("the slot's gh refuses a merge or an approval (#158)", () => {
  const runWrapper = (args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh-"));
    const bin = join(dir, "bin");
    const fake = join(dir, "fake");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho REAL \"$@\"\n", { mode: 0o755 });
    const homeDir = join(dir, "home");
    mkdirSync(join(homeDir, ".config", "agent-swarm"), { recursive: true });
    // #196: a slot with a token (an owner for which the App is installed); HOME is a temp dir so the merge audit stays out of
    // the real host's work/audit.
    writeFileSync(join(homeDir, ".config", "agent-swarm", "gh-app-token-o"), "ghs_test_o\n");
    writeFileSync(join(homeDir, ".config", "agent-swarm", "gh-app-token-org"), "ghs_test_org\n");
    try {
      // cwd is the temp dir (not a git checkout): otherwise the wrapper reads this repository's origin (a real github remote)
      // as the repository the command is about, which no test token matches.
      return { out: execFileSync("/bin/sh", [join(bin, "gh"), ...args], { cwd: dir, env: { ...process.env, HOME: homeDir, PATH: `${bin}:${fake}:/usr/bin:/bin` }, encoding: "utf8" }), err: "" };
    } catch (e: any) {
      return { out: String(e.stdout ?? ""), err: String(e.stderr ?? "") };
    }
  };
  it("refuses gh pr merge naming pr_merge, and passes a read through", () => {
    const r = runWrapper(["pr", "merge", "1", "-R", "o/r"]);
    expect(r.err).toContain("pr_merge");
    expect(r.err).toContain("does not merge");
    const ok = runWrapper(["pr", "view", "1", "-R", "o/r"]);
    expect(ok.out).toContain("REAL pr view 1 -R o/r");
  });
  it("refuses gh pr review --approve and gh api merge/review requests", () => {
    expect(runWrapper(["pr", "review", "1", "--approve"]).err).toContain("review-post");
    expect(runWrapper(["api", "repos/o/r/pulls/1/merge", "-X", "PUT"]).err).toContain("does not merge");
    expect(runWrapper(["api", "repos/o/r/pulls/1/reviews", "-f", "event=APPROVE"]).err).toContain("review-post");
  });
  it("refuses GraphQL mergePullRequest and enablePullRequestAutoMerge, inline and from a query file (#189)", () => {
    expect(runWrapper(["api", "graphql", "-f", "query=mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { id } } }"]).err).toContain("does not merge");
    expect(runWrapper(["api", "graphql", "-f", "query=mutation { enablePullRequestAutoMerge(input:{pullRequestId:\"x\"}) { pullRequest { id } } }"]).err).toContain("does not merge");
    const q = join(mkdtempSync(join(tmpdir(), "slotq-")), "merge.graphql");
    writeFileSync(q, "mutation { mergePullRequest(input:{pullRequestId:\"x\"}) { pullRequest { id } } }\n");
    expect(runWrapper(["api", "graphql", "-F", `query=@${q}`]).err).toContain("does not merge");
    expect(runWrapper(["api", "graphql", "--input", q]).err).toContain("does not merge");
    // a read-only GraphQL query passes through; a query on stdin is refused (it cannot be inspected)
    expect(runWrapper(["api", "graphql", "-f", "query={viewer{login}}"]).out).toContain("REAL api graphql");
    expect(runWrapper(["api", "graphql", "--input", "-"]).err).toContain("GraphQL query from stdin");
    expect(runWrapper(["api", "graphql", "-F", "query=@-"]).err).toContain("GraphQL query from stdin");
  });
});

describe("the slot's pkill and killall refuse a kill by user (#161 follow-up)", () => {
  const runKiller = (name: string, args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "slotkill-"));
    const bin = join(dir, "bin");
    const fake = join(dir, "fake");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(bin, name), KILLER_WRAPPER, { mode: 0o755 });
    writeFileSync(join(fake, name), "#!/bin/sh\necho REAL \"$@\"\n", { mode: 0o755 });
    try {
      return { out: execFileSync("/bin/sh", [join(bin, name), ...args], { env: { ...process.env, PATH: `${bin}:${fake}:/usr/bin:/bin` }, encoding: "utf8" }), err: "" };
    } catch (e: any) {
      return { out: String(e.stdout ?? ""), err: String(e.stderr ?? "") };
    }
  };
  it("refuses pkill -9 -u shinaoka and killall -u, and passes a named pattern", () => {
    expect(runKiller("pkill", ["-9", "-u", "shinaoka"]).err).toContain("by user");
    expect(runKiller("killall", ["-u", "shinaoka"]).err).toContain("by user");
    expect(runKiller("pkill", ["-9", "kache"]).out).toContain("REAL -9 kache");
  });
});

describe("the slot's gh refuses a duplicate PR for an issue (#165)", () => {
  const runCreate = (args: string[], prs: unknown[] = [], headPrs: Record<string, number> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh-pr-"));
    const bin = join(dir, "bin");
    const fake = join(dir, "fake");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    // a fake gh: pr list answers the two queries the wrapper makes; others echo
    writeFileSync(join(fake, "gh"), `#!/bin/sh
case "$1 $2" in
  "repo view") echo "org/repo"; exit 0 ;;
  "pr list")
    head=""
    prev=""
    for a in "$@"; do [ "$prev" = "--head" ] && head=$a; prev=$a; done
    if [ -n "$head" ]; then
      case "$head" in ${Object.keys(headPrs).map((k) => `"${k}") echo '[{"number":${headPrs[k]}}]'; exit 0 ;;`).join("\n        ")} esac
      echo '[]'; exit 0
    fi
    echo '${JSON.stringify(prs)}'
    exit 0 ;;
esac
echo REAL "$@"
`);
    chmodSync(join(fake, "gh"), 0o755);
    const homeDir = join(dir, "home");
    mkdirSync(join(homeDir, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(homeDir, ".config", "agent-swarm", "gh-app-token-org"), "ghs_test_org\n");
    writeFileSync(join(homeDir, ".config", "agent-swarm", "gh-app-token-o"), "ghs_test_o\n");
    try {
      // cwd is the temp dir (not a git checkout): otherwise the wrapper reads this repository's origin (a real github remote)
      // as the repository the command is about, which no test token matches.
      return { out: execFileSync("/bin/sh", [join(bin, "gh"), ...args], { cwd: dir, env: { ...process.env, HOME: homeDir, PATH: `${bin}:${fake}:/usr/bin:/bin` }, encoding: "utf8" }), err: "" };
    } catch (e: any) {
      return { out: String(e.stdout ?? ""), err: String(e.stderr ?? "") };
    }
  };
  const open = [{ number: 3132, headRefName: "fix/3130-validate", body: "Closes #3130" }, { number: 9, headRefName: "other", body: "Refs #3130" }];

  it("refuses when an open PR already closes the issue, naming it", () => {
    const r = runCreate(["pr", "create", "-R", "org/repo", "--head", "fix/3130-a", "--title", "t", "--body", "Closes #3130"], open);
    expect(r.err).toMatch(/already has an open PR #3132 \(fix\/3130-validate\) closing issue #3130/);
    expect(r.err).toContain("#165");
  });

  it("refuses when the head branch already has an open PR", () => {
    const r = runCreate(["pr", "create", "-R", "org/repo", "--head", "fix/other", "--title", "t", "--body", "new work"], [], { "fix/other": 77 });
    expect(r.err).toMatch(/already has an open PR #77 for branch fix\/other/);
  });

  it("passes a new issue's PR through, and the repo comes from the checkout when -R is absent", () => {
    const ok = runCreate(["pr", "create", "--head", "fix/3131", "--title", "t", "--body", "Closes #3131"], []);
    expect(ok.out).toContain("REAL pr create");
    // no -R: repo view fills it, and an existing PR closing #3130 is still found
    const dup = runCreate(["pr", "create", "--head", "fix/x", "--title", "t", "--body", "Fixes #3130"], open);
    expect(dup.err).toContain("#3132");
  });
});

describe("the slot's gh uses the App token for the repository's owner (#166)", () => {
  const runWith = (args: string[], token: string | undefined, ageMinutes = 0) => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh-app-"));
    const bin = join(dir, "bin");
    const fake = join(dir, "fake");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho TOKEN=${GH_TOKEN:-none} REAL \"$@\"\n", { mode: 0o755 });
    const home = join(dir, "home");
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    if (token !== undefined) {
      const f = join(home, ".config", "agent-swarm", "gh-app-token-org");
      writeFileSync(f, `${token}\n`, { mode: 0o600 });
      if (ageMinutes) { const t = new Date(Date.now() - ageMinutes * 60_000); utimesSync(f, t, t); }
    }
    try {
      return { out: execFileSync("/bin/sh", [join(bin, "gh"), ...args], { env: { ...process.env, HOME: home, PATH: `${bin}:${fake}:/usr/bin:/bin`, GH_TOKEN: "" }, encoding: "utf8" }), err: "" };
    } catch (e: any) {
      return { out: String(e.stdout ?? ""), err: String(e.stderr ?? "") };
    }
  };
  it("passes a fresh owner token to the real gh and ignores a stale one", () => {
    const fresh = runWith(["pr", "view", "1", "-R", "org/repo"], "ghs_fresh123");
    expect(fresh.out).toContain("TOKEN=ghs_fresh123 REAL pr view 1 -R org/repo");
    // an hour-old file is stale (the dispatcher refreshes every 20 minutes)
    const stale = runWith(["pr", "view", "1", "-R", "org/repo"], "ghs_old123", 61);
    expect(stale.out).not.toContain("ghs_old123");
    // #228: an owner the App is not installed on gets an anonymous read of public data (never the host's personal login),
    // and the slot says which happened
    const none = runWith(["pr", "view", "1", "-R", "other/repo"], "ghs_fresh123");
    expect(none.out).toContain("TOKEN=none REAL pr view 1 -R other/repo");
    expect(none.err).not.toContain("To get started with GitHub CLI");
    // a command that is not a public read is still refused with the plain token message
    const write = runWith(["pr", "create", "-R", "other/repo", "--title", "t", "--body", "b"], "ghs_fresh123");
    expect(write.out).toBe("");
    expect(write.err).toMatch(/no usable GitHub App installation token for other in this slot/);
  });
});


describe("the slot has its own HOME and credentials, never the owner's gh login (#189)", () => {
  const slotHome = () => join(root, "s1", ".agent", "home");
  it("copies the App tokens into the slot HOME and points git and gh there; the owner's credential helper is stripped", () => {
    // the host has an App token and a personal gh login; the slot gets the token, not the login
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_abc123\n", { mode: 0o600 });
    writeFileSync(join(home, ".config", "agent-swarm", "secrets.env"), "GH_TOKEN=personal\nOLLAMA_API_KEY=keep\n");
    writeFileSync(join(home, ".config", "gh", "hosts.yml"), "github.com:\n  oauth_token: gho_personal\n");
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Hiroshi\n\temail = h@example.invalid\n[credential \"https://github.com\"]\n\thelper = !gh auth git-credential\n[alias]\n\tst = status\n");
    prep();
    expect(existsSync(join(slotHome(), ".config", "gh"))).toBe(false);
    expect(existsSync(join(slotHome(), ".config", "agent-swarm", "secrets.env"))).toBe(false);
    expect(readFileSync(join(slotHome(), ".config", "agent-swarm", "gh-app-token-org"), "utf8")).toBe("ghs_abc123\n");
    expect(statSync(join(slotHome(), ".config", "agent-swarm", "gh-app-token-org")).mode & 0o777).toBe(0o600);
    const env = JSON.parse(readFileSync(join(root, "s1", ".agent", "env.json"), "utf8"));
    expect(env.GIT_CONFIG_GLOBAL).toBe(join(slotHome(), ".gitconfig"));
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GH_CONFIG_DIR).toBe(join(slotHome(), ".config", "gh"));
    const gitconfig = readFileSync(join(slotHome(), ".gitconfig"), "utf8");
    expect(gitconfig).toContain("name = Hiroshi"); // the rest of the owner's git config is kept
    expect(gitconfig).not.toContain("gh auth git-credential"); // the personal credential helper is not
    expect(gitconfig).toContain(join(root, "s1", ".agent", "bin", "git-credential"));
    expect(stripCredentialSections("[user]\n\tname = X\n[credential \"https://github.com\"]\n\thelper = store\n[alias]\n\tco = checkout\n")).toBe("[user]\n\tname = X\n[alias]\n\tco = checkout\n");
  });
  it("the wrapper runs gh in the slot HOME with the App token only, and warns instead of falling back to the personal login", () => {
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_abc123\n");
    prep();
    const fake = join(tmp, "fakebin");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho HOME=\"$HOME\" TOKEN=\"\${GH_TOKEN:-}\" CFG=\"\${GH_CONFIG_DIR:-}\"\n", { mode: 0o755 });
    const wrapper = join(root, "s1", ".agent", "bin", "gh");
    const env = { ...process.env, PATH: `${join(root, "s1", ".agent", "bin")}:${fake}:/usr/bin:/bin`, HOME: home, GH_TOKEN: "inherited-personal", GH_CONFIG_DIR: join(home, ".config", "gh") };
    const out = (spawnSync("/bin/sh", [wrapper, "pr", "list", "-R", "org/repo"], { env, encoding: "utf8" }).stdout ?? "").trim();
    expect(out).toContain(`HOME=${slotHome()}`);
    expect(out).toContain("TOKEN=ghs_abc123");
    expect(out).toContain(`CFG=${join(slotHome(), ".config", "gh")}`);
    // a stale token: the wrapper passes no token (nothing from the inherited environment or the owner's login is used) and
    // says it is running the read anonymously (#228); a command that is not a public read is refused instead (`pr create`
    // is checked in the #166 block).
    utimesSync(join(slotHome(), ".config", "agent-swarm", "gh-app-token-org"), new Date(0), new Date(0));
    const stale = spawnSync("/bin/sh", [wrapper, "pr", "list", "-R", "org/repo"], { env, encoding: "utf8" });
    // the inherited personal token is not passed on: the read runs anonymously (#228) and stays in the slot's HOME
    expect(stale.stdout).toContain(`HOME=${slotHome()}`);
    expect(stale.stdout).not.toContain("inherited-personal");
    expect(stale.stdout).toContain(`CFG=${join(slotHome(), ".config", "gh")}`);
    expect(stale.stderr).toContain("no GitHub App installation for org in this slot");
    expect(stale.stderr).not.toContain("To get started with GitHub CLI");
  });
  it("the git credential helper returns the App token for the repository's owner and nothing for another host or a stale token", () => {
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_abc123\n");
    prep();
    const helper = join(root, "s1", ".agent", "bin", "git-credential");
    writeFileSync(helper, GIT_CREDENTIAL, { mode: 0o755 });
    const ask = (input: string) => spawnSync("/bin/sh", [helper], { input, encoding: "utf8" });
    const ok = ask("protocol=https\nhost=github.com\npath=org/repo\n\n");
    expect(ok.stdout).toBe("username=x-access-token\npassword=ghs_abc123\n");
    expect(ask("protocol=https\nhost=gitlab.com\npath=org/repo\n\n").stdout).toBe("");
    expect(ask("protocol=http\nhost=github.com\npath=org/repo\n\n").stdout).toBe("");
    utimesSync(join(slotHome(), ".config", "agent-swarm", "gh-app-token-org"), new Date(0), new Date(0));
    const stale = ask("protocol=https\nhost=github.com\npath=org/repo\n\n");
    expect(stale.stdout).toBe("");
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("stale");
  });
});


describe("a merge attempt from a slot leaves an audit line outside the slot (#188/#189)", () => {
  it("records gh pr merge and gh api merge attempts in the host's work/audit, with time, slot, route and argv", () => {
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-tensor4all"), "ghs_t4\n");
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_org\n");
    prep();
    const fake = join(tmp, "fakebin");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho REAL \"$@\"\n", { mode: 0o755 });
    const wrapper = join(root, "s1", ".agent", "bin", "gh");
    const env = { ...process.env, PATH: `${join(root, "s1", ".agent", "bin")}:${fake}:/usr/bin:/bin`, HOME: home };
    spawnSync("/bin/sh", [wrapper, "pr", "merge", "303", "-R", "tensor4all/colmat-benchmark"], { env, encoding: "utf8" });
    spawnSync("/bin/sh", [wrapper, "api", "repos/tensor4all/colmat-benchmark/pulls/303/merge", "-X", "PUT"], { env, encoding: "utf8" });
    const file = join(home, "work", "audit", "merge-attempts.jsonl");
    expect(existsSync(file)).toBe(true);
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ slot: "s1", route: "gh-pr-merge", result: "refused" });
    expect(lines[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(lines[0].argv).toContain("pr merge 303 -R tensor4all/colmat-benchmark");
    expect(lines[1]).toMatchObject({ route: "gh-api-merge" });
    // the audit survives a prepare of the slot (it is outside the slot)
    prep();
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  });
});


describe("the slot gitconfig is not glued and the push credential is verified (#192/#193)", () => {
  it("ends the copied gitconfig with a newline even when the host file has none, so [credential] parses", () => {
    // a host gitconfig with no trailing newline and no credential section: the old join glued `[credential]` on the email
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Hiroshi\n\temail = h@example.invalid");
    prep();
    const text = readFileSync(join(root, "s1", ".agent", "home", ".gitconfig"), "utf8");
    expect(text).toContain("email = h@example.invalid\n[credential]\n");
    expect(text.split("\n").filter((l) => l.includes("email") && l.includes("[credential]"))).toEqual([]);
    const r = execFileSync("git", ["config", "--file", join(root, "s1", ".agent", "home", ".gitconfig"), "--get", "credential.helper"], { encoding: "utf8" }).trim();
    expect(r).toBe(join(root, "s1", ".agent", "bin", "git-credential"));
  });
  it("lists the owners with an App token in the result and refuses to prepare a slot that could not push", () => {
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_abc123\n");
    const r = prep();
    expect(r.credentials).toEqual(["org"]);
    // no token for the requested owner while the host has tokens for another owner: prepare refuses with the reason
    rmSync(join(home, ".config", "agent-swarm", "gh-app-token-org"));
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-other"), "ghs_other\n");
    let err = "";
    try { prep(); } catch (e) { err = (e as Error).message; }
    expect(err).toMatch(/no GitHub App installation token for any of org/);
  });
});


describe("the slot gh says plainly when its App token is absent, and gh auth works the slot way (#196)", () => {
  const runSlot = (args: string[], tokens: Record<string, string>, cwd?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh196-"));
    const bin = join(dir, "bin");
    const fake = join(dir, "fake");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    mkdirSync(join(dir, "home", ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\necho TOKEN=\"\${GH_TOKEN:-none}\" REAL \"$@\"\n", { mode: 0o755 });
    for (const [owner, content] of Object.entries(tokens)) writeFileSync(join(dir, "home", ".config", "agent-swarm", `gh-app-token-${owner}`), content);
    // default cwd: the temp dir, not this repository (a real github remote would resolve to its owner). spawnSync so stderr
    // is read on success too (the wrapper warns when it cannot choose a token and still runs gh).
    const r = spawnSync("/bin/sh", [join(bin, "gh"), ...args], { cwd: cwd ?? dir, env: { ...process.env, HOME: join(dir, "home"), PATH: `${bin}:${fake}:/usr/bin:/bin`, GH_TOKEN: "" } as any, encoding: "utf8" });
    return { out: String(r.stdout ?? ""), err: String(r.stderr ?? "") };
  };

  it("an empty, malformed or stale token file is named — a read runs anonymously (#228), a write is refused", () => {
    const empty = runSlot(["pr", "view", "1", "-R", "org/repo"], { org: "\n" });
    expect(empty.out).toContain("TOKEN=none REAL pr view 1 -R org/repo");
    expect(empty.err).toMatch(/no GitHub App installation for org in this slot/);
    expect(empty.err).not.toContain("To get started with GitHub CLI");
    const bad = runSlot(["pr", "view", "1", "-R", "org/repo"], { org: "not-a-token\n" });
    expect(bad.out).toContain("TOKEN=none");
    expect(bad.err).toMatch(/no GitHub App installation for org in this slot/);
    // a command that is not a public read: the plain token message, and gh is not run
    const write = runSlot(["pr", "create", "-R", "org/repo", "--title", "t", "--body", "b"], { org: "\n" });
    expect(write.out).toBe("");
    expect(write.err).toMatch(/no usable GitHub App installation token for org in this slot \(missing, stale or malformed\)/);
    expect(write.err).toMatch(/not a login problem/);
  });

  it("gh auth status shows the slot token, gh auth setup-git is a no-op, gh auth login is refused", () => {
    const status = runSlot(["auth", "status"], { org: "ghs_abc123\n" });
    expect(status.out).toContain("the slot's GitHub App installation token for org is available");
    expect(status.out).toContain("no personal gh login");
    const none = runSlot(["auth", "status"], {});
    expect(none.err).toMatch(/no GitHub App token chosen/);
    const setup = runSlot(["auth", "setup-git"], { org: "ghs_abc123\n" });
    expect(setup.out).toContain("nothing to set up");
    expect(setup.out).toContain(".agent/bin/git-credential");
    const login = runSlot(["auth", "login"], { org: "ghs_abc123\n" });
    expect(login.err).toMatch(/refused: a worker slot has no personal GitHub login/);
  });

  it("uses the slot's only fresh token when the command names no repository (but not when two owners' tokens are there)", () => {
    const one = runSlot(["pr", "view", "1"], { org: "ghs_only\n" });
    expect(one.out).toContain("TOKEN=ghs_only REAL pr view 1");
    const two = runSlot(["pr", "view", "1"], { org: "ghs_a\n", other: "ghs_b\n" });
    expect(two.out).toContain("TOKEN=none");
    expect(two.err).toMatch(/no GitHub App token could be chosen/);
  });

  it("prepares gh-preflight: it prints the gh identity and whether git can reach origin", () => {
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_abc123\n");
    prep();
    const bin = join(root, "s1", ".agent", "bin");
    expect(existsSync(join(bin, "gh-preflight"))).toBe(true);
    const fake = join(tmp, "fakebin");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\ncase \"$1 $2\" in \"api graphql\") echo agent-swarm-shinaoka[bot] ;; *) echo REAL \"$@\" ;; esac\n", { mode: 0o755 });
    const clone = join(root, "s1", "repo-a");
    const out = execFileSync("/bin/sh", [join(bin, "gh-preflight")], {
      cwd: clone, encoding: "utf8",
      env: { ...process.env, HOME: join(root, "s1", ".agent", "home"), GIT_CONFIG_GLOBAL: join(root, "s1", ".agent", "home", ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", PATH: `${bin}:${fake}:/usr/bin:/bin` },
    });
    expect(out).toContain("repo: ");
    expect(out).toContain("gh identity: agent-swarm-shinaoka[bot]");
    expect(out).toContain("git push credential: ok");
  });
});


describe("the slot refuses a second PR for the same step (#224)", () => {
  it("writes the step into job.json, and the gh wrapper refuses a pr create for a step that already has an open PR", () => {
    const r = prep({ step: "p833.4" });
    const job = JSON.parse(readFileSync(join(root, "s1", ".agent", "job.json"), "utf8"));
    expect(job.step).toBe("p833.4");
    const wrapper = readFileSync(join(root, "s1", ".agent", "bin", "gh"), "utf8");
    // the guard reads the step from job.json and tests the step id (p833.4) and its branch slug (p833-4)
    expect(wrapper).toContain(".agent/job.json");
    expect(wrapper).toContain("tr '.' '-'");
    expect(wrapper).toContain("step $step_id already has an open PR");
    // #225: the emitted script must parse as sh (a quote broken by the filter made every gh call fall through), and the
    // filter must emit nothing when no PR matches (the `// empty` half).
    expect(spawnSync("sh", ["-n", join(root, "s1", ".agent", "bin", "gh")]).status).toBe(0);
    expect(wrapper).toContain(".[0] // empty");
    expect(r.dir).toBeTruthy();
  });
});


describe("the step-PR guard's jq filter (#225)", () => {
  const jq = (json: unknown, id: string) => {
    const r = spawnSync("jq", ["-r", "--arg", "id", id, "--arg", "slug", id.replace(/\./g, "-"), STEP_PR_HIT_JQ], { input: JSON.stringify(json), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };

  it("prints nothing when no open PR carries the step (the created PR is allowed)", () => {
    expect(jq([], "p838.1")).toBe("");
    expect(jq([{ number: 12, title: "other work", headRefName: "fix/other", body: "unrelated" }], "p838.1")).toBe("");
    // a step id that is a prefix of another step's must not match
    expect(jq([{ number: 12, title: "p838.10 work", headRefName: "ci/p838-10-x", body: "p838.10" }], "p838.1")).toBe("");
  });

  it("names the PR whose branch slug or body names the step", () => {
    expect(jq([{ number: 3306, title: "t", headRefName: "ci/p833-4-ref-aware-gpu-crates", body: "" }], "p833.4")).toBe("#3306 (ci/p833-4-ref-aware-gpu-crates)");
    expect(jq([{ number: 3307, title: "p833.4 GPU fix", headRefName: "other", body: "Step p833.4" }], "p833.4")).toBe("#3307 (other)");
  });
});


describe("the slot's gh allows public reads without an App token (#228)", () => {
  /** A slot with the real wrapper and a fake `gh` behind it; returns a runner for commands. */
  const slot = () => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh-anon-"));
    const bin = join(dir, ".agent", "bin");
    mkdirSync(bin, { recursive: true });
    mkdirSync(join(dir, ".agent", "home"), { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    const realDir = join(dir, "realbin");
    mkdirSync(realDir);
    const log = join(dir, "calls.log");
    writeFileSync(join(realDir, "gh"), `#!/bin/sh\nprintf 'CALL %s\\n' "$*" >> "${log}"\nprintf 'TOKEN %s\\n' "\${GH_TOKEN:-none}" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    const run = (args: string[]) => {
      const r = spawnSync(join(bin, "gh"), args, {
        encoding: "utf8",
        env: { PATH: `${realDir}:/usr/bin:/bin`, HOME: join(dir, ".agent", "home") },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
    return { run, calls };
  };

  it("runs a third-party release download and a GET api call anonymously", () => {
    const { run, calls } = slot();
    expect(run(["release", "download", "-R", "rhysd/actionlint", "-p", "x"]).status).toBe(0);
    expect(run(["api", "repos/rhysd/actionlint/releases/latest"]).status).toBe(0);
    expect(run(["repo", "view", "-R", "rhysd/actionlint"]).status).toBe(0);
    const log = calls();
    expect(log.filter((l) => l.startsWith("CALL"))).toEqual([
      "CALL release download -R rhysd/actionlint -p x",
      "CALL api repos/rhysd/actionlint/releases/latest",
      "CALL repo view -R rhysd/actionlint",
    ]);
    // no token was invented: the real gh ran without GH_TOKEN
    expect(log.filter((l) => l.startsWith("TOKEN"))).toEqual(["TOKEN none", "TOKEN none", "TOKEN none"]);
  });

  it("refuses a write outside the installation, and names the public fallback otherwise", () => {
    const { run, calls } = slot();
    const post = run(["api", "-X", "POST", "repos/rhysd/actionlint/issues"]);
    expect(post.status).toBe(1);
    expect(post.out).toMatch(/is a write on a repository this slot has no GitHub App token/);
    expect(calls()).toEqual([]); // the real gh never ran
    const write = run(["pr", "create", "-R", "rhysd/actionlint", "--title", "t", "--body", "b"]);
    expect(write.status).toBe(1);
    expect(write.out).toMatch(/no usable GitHub App installation token for rhysd in this slot/);
    expect(write.out).toMatch(/not a login problem/);
  });
});


describe("the runner's Matrix token is not in the slot (#227)", () => {
  it("writes runner.json without the token and keeps the token in a 0600 file outside the slot", () => {
    const secrets = mkdtempSync(join(tmpdir(), "secrets-"));
    const runner = JSON.stringify({ homeserver: "http://hs", user_id: "@s1:x", access_token: "syt_SECRET_VALUE_123", room_id: "!r:x", thread_root: "$t", lead: "@lead:x", allowed_senders: ["@lead:x"], wake_budget: { max: 5, window_seconds: 600 } });
    prep({ runner, secretsDir: secrets });
    const cfg = JSON.parse(readFileSync(join(root, "s1", ".agent", "runner.json"), "utf8"));
    expect(cfg.access_token).toBeUndefined();
    expect(cfg.homeserver).toBe("http://hs");
    expect(cfg.room_id).toBe("!r:x");
    // nothing under the slot carries the token
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "home" ? [] : walk(join(dir, e.name))) : [join(dir, e.name)]);
    for (const f of walk(join(root, "s1"))) expect(readFileSync(f, "utf8"), f).not.toContain("syt_SECRET_VALUE_123");
    // the secret lives outside, 0600
    const secretFile = join(secrets, "s1.json");
    expect(JSON.parse(readFileSync(secretFile, "utf8"))).toEqual({ access_token: "syt_SECRET_VALUE_123" });
    expect(statSync(secretFile).mode & 0o777).toBe(0o600);
  });

  it("the runner reads the token from RUNNER_TOKEN_FILE when runner.json has none", async () => {
    const { loadRunnerConfig } = await import("../../src/runner/config.js");
    const secrets = mkdtempSync(join(tmpdir(), "secrets2-"));
    prep({ runner: JSON.stringify({ homeserver: "http://hs", user_id: "@s1:x", access_token: "syt_OTHER_456", room_id: "!r:x", thread_root: "$t", lead: "@lead:x", allowed_senders: ["@lead:x"], wake_budget: { max: 5, window_seconds: 600 } }), secretsDir: secrets });
    const env: NodeJS.ProcessEnv = { RUNNER_TOKEN_FILE: join(secrets, "s1.json") };
    const cfg = loadRunnerConfig(join(root, "s1", ".agent", "runner.json"), env);
    expect(cfg.accessToken).toBe("syt_OTHER_456");
    expect(env.RUNNER_TOKEN_FILE).toBeUndefined(); // removed so the CLI it starts never sees it
  });
});


describe("a rejected App token is named at the shim (#232)", () => {
  it("a 401 from the token check prints one actionable line and still runs the command", () => {
    const dir = mkdtempSync(join(tmpdir(), "slotgh401-"));
    const bin = join(dir, ".agent", "bin"), fake = join(dir, "fake"), home = join(dir, ".agent", "home");
    mkdirSync(bin, { recursive: true }); mkdirSync(fake, { recursive: true }); mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    writeFileSync(join(bin, "gh"), GH_WRAPPER, { mode: 0o755 });
    writeFileSync(join(home, ".config", "agent-swarm", "gh-app-token-org"), "ghs_fresh123\n", { mode: 0o600 });
    writeFileSync(join(fake, "gh"), "#!/bin/sh\ncase \"$*\" in 'api rate_limit') echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1 ;; esac\necho \"REAL $*\"\n", { mode: 0o755 });
    const r = spawnSync("/bin/sh", [join(bin, "gh"), "pr", "view", "1", "-R", "org/repo"], { env: { PATH: `${fake}:/usr/bin:/bin`, HOME: home }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("REAL pr view 1 -R org/repo"); // the command still runs
    expect(r.stderr).toMatch(/App token for org in this slot is rejected by GitHub \(401 Bad credentials\)/);
    expect(r.stderr).toMatch(/not a permissions problem/);
    expect(r.stderr).toMatch(/report it to your lead/);
  });

  it("the slot's token copy keeps the mint time, so an old token does not look fresh (#232)", () => {
    // a token file minted 50 minutes ago on the host
    mkdirSync(join(home, ".config", "agent-swarm"), { recursive: true });
    const hostToken = join(home, ".config", "agent-swarm", "gh-app-token-org");
    writeFileSync(hostToken, "ghs_old_but_valid\n", { mode: 0o600 });
    const minted = new Date(Date.now() - 50 * 60_000);
    utimesSync(hostToken, minted, minted);
    prep();
    const copy = join(root, "s1", ".agent", "home", ".config", "agent-swarm", "gh-app-token-org");
    const age = (Date.now() - statSync(copy).mtimeMs) / 60_000;
    expect(age).toBeGreaterThan(45); // the copy carries the mint's age, not "now"
  });
});


describe("the slot's review-post writes an expanded provenance line (#241)", () => {
  it("the jq in the script expands the worker, kind, CLI, provider and model", () => {
    // run the script's own jq program against a provenance file, with the real jq
    const m = /prov=\$\{\}|prov=\$\(jq -r '([\s\S]*?)' \.agent\/verdict-provenance\.json/.exec(REVIEW_POST);
    const prog = m?.[1] ?? REVIEW_POST.slice(REVIEW_POST.indexOf("(.worker //"), REVIEW_POST.indexOf("' .agent/verdict-provenance.json"));
    expect(prog).toContain("(.worker //");
    const fixture = JSON.stringify({ worker: "mac-w9", kind: "pi-deepseek-mac", cli: "pi", provider: "deepseek", model: "deepseek-v4.1-flash" });
    const r = spawnSync("jq", ["-r", prog], { input: fixture, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const line = r.stdout.trim();
    expect(line).toBe("Reviewed by: mac-w9 (pi-deepseek-mac): pi/deepseek/deepseek-v4.1-flash");
    expect(line).not.toMatch(/\(\$[wkcpm]\)/); // no unexpanded placeholder
    // and the template emits jq's interpolation backslashes (a TS template once ate them, posting the raw placeholders)
    expect(REVIEW_POST).toContain('"Reviewed by: \\($w)"');
  });

  it("refuses to post when the provenance line still holds a placeholder, and refuses a duplicate kind at a head", () => {
    expect(REVIEW_POST).toMatch(/did not expand/);
    expect(REVIEW_POST).toMatch(/one verdict per head and kind/);
    // the script as emitted parses
    const f = join(mkdtempSync(join(tmpdir(), "rp-")), "review-post");
    writeFileSync(f, REVIEW_POST, { mode: 0o755 });
    expect(spawnSync("sh", ["-n", f]).status).toBe(0);
  });
});


describe("a slot of the wrong model posts no verdict (#251)", () => {
  it("the script refuses when the job asked for GPT and the slot is DeepSeek", () => {
    expect(REVIEW_POST).toContain("asked for a GPT reviewer");
    expect(REVIEW_POST).toMatch(/exit 4/);
    // the check reads the job's model and the slot's own kind
    expect(REVIEW_POST).toContain('.agent/job.json');
    expect(REVIEW_POST).toContain('.agent/kind');
  });
});

describe("a slot's gh refuses a merge whatever the flag order (#277)", () => {
  it("matches `pr merge` anywhere in the command line", () => {
    expect(GH_WRAPPER).toContain(`cmdline=$(printf ' %s' "$@")`);
    expect(GH_WRAPPER).toMatch(/\\*" pr merge "/);
    // the whole line is scanned, so a global flag before the subcommand cannot slip past
    expect(GH_WRAPPER).not.toMatch(/case "\$1 \$2" in\n  "pr merge"\)/);
  });
});

describe("a verdict with no provider is not posted (#283)", () => {
  it("the script refuses when the provenance says unknown", () => {
    expect(REVIEW_POST).toContain("provenance is unknown");
    expect(REVIEW_POST).toMatch(/exit 5/);
  });
});

describe("a verdict without provenance is replaced at the same head (#285)", () => {
  it("the slot's duplicate guard counts only attributed verdicts", () => {
    // the emitted shell keeps the escaped quotes of the jq filter (#302: the template used to eat them)
    expect(REVIEW_POST).toContain('select((.body // \\"\\") | test(\\"Reviewed by:\\"))');
    expect(REVIEW_POST).toMatch(/leaves the head unusable: this one replaces it/);
  });
});

describe("the slot's review-post on a real call (#302)", () => {
  const HEAD = "aaaaaaaabbbbbbbbccccccccddddddddeeeeeeee";
  const run = (o: { body?: string; provenance?: string; seen?: number; status?: string; verdict?: string; head?: string; prHead?: string } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "rp302-"));
    const bin = join(dir, ".agent", "bin");
    const fake = join(dir, "fake");
    const cap = join(dir, "cap");
    mkdirSync(bin, { recursive: true });
    mkdirSync(fake, { recursive: true });
    mkdirSync(cap, { recursive: true });
    writeFileSync(join(bin, "review-post"), REVIEW_POST, { mode: 0o755 });
    writeFileSync(join(dir, ".agent", "kind"), "claude-opus-evo\n");
    writeFileSync(join(dir, ".agent", "verdict-provenance.json"), o.provenance ?? JSON.stringify({ worker: "evo-w9", kind: "claude-opus-evo", cli: "claude", provider: "anthropic", model: "opus" }));
    const bodyFile = join(dir, "body.md");
    writeFileSync(bodyFile, o.body ?? "Looks good.\n");
    writeFileSync(join(fake, "gh"), `#!/bin/sh
jqexpr=""; body=""; prev=""
for a in "$@"; do
  case "$prev" in --jq) jqexpr="$a" ;; --body-file) body="$a" ;; esac
  prev="$a"
done
case "$*" in
  *"/pulls/"*) case "$jqexpr" in *"head.sha"*) echo "${o.prHead ?? HEAD}" ;; esac; exit 0 ;;
  *"pr view"*) echo "GRAPHQL-CALLED" >&2; exit 7 ;;
  *"pr review"*) echo "review $*" >> "${cap}/calls"; exit 0 ;;
  *"pr comment"*)
    echo "comment $*" >> "${cap}/calls"
    [ -n "$body" ] && cp "$body" "${cap}/comment.md"
    exit 0 ;;
  *"comments?per_page"*)
    case "$jqexpr" in *length*) echo "${o.seen ?? 0}" ;; *) echo "" ;; esac
    exit 0 ;;
  *"reviews"*) echo ""; exit 0 ;;
  *"commits/"*"status"*) echo "${o.status ?? "success"}"; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
    const args = [join(bin, "review-post"), "org/repo", "344", o.verdict ?? "APPROVE", bodyFile, ...(o.head ? [o.head] : [])];
    const r = spawnSync("sh", args, { cwd: dir, env: { ...process.env, PATH: `${fake}:${process.env.PATH ?? ""}` }, encoding: "utf8" });
    const calls = existsSync(join(cap, "calls")) ? readFileSync(join(cap, "calls"), "utf8") : "";
    const comment = existsSync(join(cap, "comment.md")) ? readFileSync(join(cap, "comment.md"), "utf8") : "";
    return { status: r.status, out: `${r.stdout ?? ""}`, err: `${r.stderr ?? ""}`, calls, comment };
  };

  it("a green head (lower-case success) posts with no /xreview-refresh and no warning", () => {
    const r = run({ status: "success" });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain("posted APPROVE at aaaaaaaa on org/repo#344");
    expect(r.err).not.toContain("warning:");
    expect(r.calls).not.toContain("/xreview-refresh");
    expect(r.comment).toContain(`Verdict: APPROVE at ${HEAD}`);
    expect(r.comment).toContain("Head reviewed: aaaaaaaabbbbbbbbccccccccddddddddeeeeeeee");
    expect(r.comment).toContain("Reviewed by: evo-w9 (claude-opus-evo): claude/anthropic/opus");
  });

  it("refuses a second verdict at the head the duplicate check counted", () => {
    const r = run({ seen: 1 });
    expect(r.status).toBe(2);
    expect(r.err).toContain("already has a APPROVE verdict at aaaaaaaa");
    expect(r.calls).not.toContain("comment");
  });

  it("uses the worker's own Reviewed by line verbatim when the body carries one", () => {
    const own = "Reviewed by: evo-w9 (claude-opus-evo): claude-code/anthropic/claude-opus-5-6";
    const r = run({ body: `Model: anthropic/claude-opus-5-6\n\n${own}\n\nLooks good.\n` });
    expect(r.status, r.err).toBe(0);
    expect(r.comment).toContain(own);
    expect(r.comment).not.toContain("claude/anthropic/opus");
    expect(r.comment.match(/Reviewed by:/g)).toHaveLength(1);
  });

  it("refuses a body Reviewed by line naming another provider", () => {
    const r = run({ body: "Reviewed by: evo-w9 (claude-opus-evo): claude/openai/gpt-6.2-sol\n\nbody\n" });
    expect(r.status).toBe(6);
    expect(r.err).toContain("names another provider than this slot's record");
    expect(r.calls).not.toContain("comment");
  });

  it("posts CHANGES_REQUESTED (the gate's word) and reads the head through REST, never gh pr view (#303)", () => {
    const r = run({ verdict: "CHANGES_REQUESTED" });
    expect(r.status, r.err).toBe(0);
    expect(r.err).not.toContain("GRAPHQL-CALLED");
    expect(r.comment).toContain(`Verdict: CHANGES_REQUESTED at ${HEAD}`);
    expect(r.calls).toContain("--request-changes");
  });

  it("accepts the full head from the caller and refuses one that is not the PR's head now (#303)", () => {
    const ok = run({ head: HEAD });
    expect(ok.status, ok.err).toBe(0);
    expect(ok.comment).toContain(`Verdict: APPROVE at ${HEAD}`);
    const stale = run({ head: "1".repeat(40) });
    expect(stale.status).toBe(1);
    expect(stale.err).toContain("the PR's head is now");
    const short = run({ head: "abc123" });
    expect(short.status).toBe(1);
    expect(short.err).toContain("full 40-hex");
    expect(short.calls).not.toContain("comment");
  });
});
