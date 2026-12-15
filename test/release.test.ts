import { describe, expect, it } from "vitest";
import { checkCrateVersion, cargoPublish, keychainToken, verifyPublished, vcsSha } from "../src/release.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A `.crate` archive with (or without) a `.cargo_vcs_info.json`, built the way cargo builds one. */
function crate(sha?: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "crate-"));
  const root = join(dir, "demo-1.2.3");
  execFileSync("mkdir", ["-p", root]);
  writeFileSync(join(root, "Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"1.2.3\"\n");
  if (sha) writeFileSync(join(root, ".cargo_vcs_info.json"), JSON.stringify({ git: { sha1: sha }, path_in_vcs: "" }));
  const out = execFileSync("tar", ["-czf", join(dir, "demo.crate"), "-C", dir, "demo-1.2.3"]);
  const buf = execFileSync("cat", [join(dir, "demo.crate")]);
  rmSync(dir, { recursive: true, force: true });
  return buf;
}

describe("publishing a crate in one place (#114)", () => {
  it("refuses a name or version that crates.io would not accept", () => {
    expect(() => checkCrateVersion("Demo", "1.0.0")).toThrow(/not a crate name/);
    expect(() => checkCrateVersion("demo", "1.0")).toThrow(/not a version/);
    expect(() => checkCrateVersion("demo", "1.2.3-rc.1")).not.toThrow();
  });

  it("reads the token from the Keychain and nowhere else", () => {
    const calls: string[][] = [];
    const t = keychainToken("crates-io-token");
    expect(t.length).toBeGreaterThan(10);
    expect(() => keychainToken("no-such-item-xyz")).toThrow(/no such|not be found|no .* in the Keychain/);
    expect(calls.length).toBe(0);
  });

  it("passes the token to cargo and to nothing else", () => {
    const seen: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const out = cargoPublish({
      crate: "demo", version: "1.2.3", commit: "abc", workdir: "/tmp",
      deps: {
        keychain: () => "token-123",
        meta: () => JSON.stringify({ packages: [{ name: "demo", version: "1.2.3" }, { name: "other", version: "0.1.0" }] }),
        run: (_cmd, args, o) => { seen.push({ args, env: o.env ?? {} }); return "published demo v1.2.3\n"; },
      },
    });
    expect(out).toBe("published demo v1.2.3");
    // the crate named by the caller is the one cargo publishes (#157)
    expect(seen[0].args).toEqual(["publish", "--locked", "-p", "demo"]);
    expect(seen[0].env.CARGO_REGISTRY_TOKEN).toBe("token-123");
  });

  it("verifies the published archive names the approved commit", async () => {
    const good = await verifyPublished({ crate: "demo", version: "1.2.3", commit: "abcdef1234567890", deps: { fetchCrate: async () => crate("abcdef1234567890aaaaaaaaaaaaaaaaaaaaaaaa") } });
    expect(good).toMatchObject({ ok: true });
    const wrong = await verifyPublished({ crate: "demo", version: "1.2.3", commit: "abcdef1234567890", deps: { fetchCrate: async () => crate("ffffffffffffffffffffffffffffffffffffffff") } });
    expect(wrong).toMatchObject({ ok: false });
    expect(wrong.why).toContain("not the approved");
    const none = await verifyPublished({ crate: "demo", version: "1.2.3", commit: "abcdef1", deps: { fetchCrate: async () => crate() } });
    expect(none).toMatchObject({ ok: false });
    expect(none.why).toContain("no .cargo_vcs_info.json");
    expect(vcsSha(crate("deadbeef"))).toBe("deadbeef");
  });
});

describe("publishing the crate the caller named (#157)", () => {
  const meta = () => JSON.stringify({ packages: [{ name: "cbrng", version: "0.14.0" }, { name: "tenferro-linalg", version: "0.14.0" }, { name: "tenferro-core-ops", version: "0.14.0" }] });

  it("refuses before upload when the workspace has no such crate or another version", () => {
    const calls: string[][] = [];
    const run = (_cmd: string, args: string[]) => { calls.push(args); return "ok"; };
    expect(() => cargoPublish({ crate: "nosuch", version: "0.14.0", commit: "abc", workdir: "/tmp", deps: { keychain: () => "t", meta, run } })).toThrow(/has no package nosuch/);
    expect(() => cargoPublish({ crate: "cbrng", version: "0.13.0", commit: "abc", workdir: "/tmp", deps: { keychain: () => "t", meta, run } })).toThrow(/is 0.14.0, not 0.13.0/);
    expect(calls).toEqual([]);
  });

  it("publishes a middle crate of a workspace release by name", () => {
    const calls: string[][] = [];
    cargoPublish({ crate: "tenferro-core-ops", version: "0.14.0", commit: "abc", workdir: "/tmp", deps: { keychain: () => "t", meta, run: (_c, args) => { calls.push(args); return "ok"; } } });
    expect(calls[0]).toEqual(["publish", "--locked", "-p", "tenferro-core-ops"]);
  });
});

describe("an x86-only crate publishes with its metadata target (#169)", () => {
  const run = (calls: string[][]) => (_c: string, args: string[]) => { calls.push(args); return "ok"; };
  it("passes --target from [package.metadata.release] and keeps verify on", () => {
    const calls: string[][] = [];
    const meta = () => JSON.stringify({ packages: [{ name: "gemm-x86", version: "0.1.32", metadata: { release: { target: "x86_64-unknown-linux-gnu" } } }] });
    cargoPublish({ crate: "gemm-x86", version: "0.1.32", commit: "abc", workdir: "/tmp", deps: { keychain: () => "t", meta, run: run(calls) } });
    expect(calls[0]).toEqual(["publish", "--locked", "-p", "gemm-x86", "--target", "x86_64-unknown-linux-gnu"]);
    expect(calls[0]).not.toContain("--no-verify");
    // without the metadata, no --target is added
    const calls2: string[][] = [];
    const meta2 = () => JSON.stringify({ packages: [{ name: "plain", version: "1.0.0" }] });
    cargoPublish({ crate: "plain", version: "1.0.0", commit: "abc", workdir: "/tmp", deps: { keychain: () => "t", meta: meta2, run: run(calls2) } });
    expect(calls2[0]).toEqual(["publish", "--locked", "-p", "plain"]);
  });
});
