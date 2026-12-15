import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Publishing a crate, in one place (issue #114). Before this, any Mac slot could run `cargo publish` because every slot runs as
 * the same user and the crates.io token sat in `~/.cargo/credentials.toml`. Two crates went out on 2026-12-12 with no owner
 * approval because of that.
 *
 * Now: the token lives in the login Keychain (`crates-io-token`), no file holds it, and this module is the only reader. A call
 * needs a ledger step whose condition is `owner_confirms` **and that is done** — which the program settles only from the
 * owner's own message — so the person is in the path. The result is verified against the published archive: the
 * `.cargo_vcs_info.json` inside the `.crate` must name the commit that was approved.
 */
export interface PublishDeps {
  /** `security find-generic-password -s <name> -w`; tests pass a fake. */
  keychain?: (name: string) => string;
  /** Run a command and return stdout; tests pass a fake. */
  run?: (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }) => string;
  /** `cargo metadata` of the workspace (tests pass a synthetic JSON): which packages exist at which versions. */
  meta?: () => string;
  /** Fetch the published archive for verification (tests return a synthetic tarball). */
  fetchCrate?: (crate: string, version: string) => Promise<Buffer>;
}

const sh = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv }): string =>
  execFileSync(cmd, args, { ...opts, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The token, from the Keychain and nowhere else. A missing item is the refusal, not a fallback to a file. */
export function keychainToken(name = "crates-io-token"): string {
  const t = sh("security", ["find-generic-password", "-s", name, "-w"], {}).trim();
  if (!t) throw new Error(`no ${name} in the Keychain: run security add-generic-password -s ${name} (the token must not live in a file)`);
  return t;
}

/** A crate name and a version, exactly as crates.io spells them. */
export function checkCrateVersion(crate: string, version: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(crate)) throw new Error(`not a crate name: ${JSON.stringify(crate)}`);
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${JSON.stringify(version)}`);
}

/**
 * The `.cargo_vcs_info.json` sha1 inside a `.crate` archive, or undefined when the archive has none. The archive is a
 * gzipped tar: it is listed first and only that one file is extracted, to stdout, so nothing is written to disk.
 */
export function vcsSha(crateTar: Buffer): string | undefined {
  try {
    // The archive is handed over as a file: tar's stdin path handling differs between GNU tar and bsdtar (macOS), and a
    // `-` that works on one reads nothing on the other. A temporary file is the portable form.
    const dir = mkdtempSync(join(tmpdir(), "crate-vcs-"));
    try {
      const file = join(dir, "a.crate");
      writeFileSync(file, crateTar);
      const list = execFileSync("tar", ["-tzf", file], { encoding: "utf8" });
      const path = list.split("\n").find((l) => l.endsWith("/.cargo_vcs_info.json") || l === ".cargo_vcs_info.json");
      if (!path) return undefined;
      const out = execFileSync("tar", ["-xzOf", file, path], { encoding: "utf8" });
      // cargo writes `{"git":{"sha1":"…"},"path_in_vcs":""}`; the bare form is accepted too, for a hand-written file.
      const j = JSON.parse(out) as { sha1?: string; git?: { sha1?: string } };
      const sha = j.git?.sha1 ?? j.sha1;
      return typeof sha === "string" ? sha : undefined;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } catch { return undefined; }
}

export interface PublishArgs {
  crate: string;
  version: string;
  /** The commit the owner approved: the tag must point at it and the archive must name it. */
  commit: string;
  /** A checkout of that tag: the publish runs from here, so the archive's path is the tagged tree. */
  workdir: string;
  deps?: PublishDeps;
}

/** Run `cargo publish` for the crate in `workdir`, with the Keychain token in its environment only. */
export function cargoPublish(a: PublishArgs): string {
  checkCrateVersion(a.crate, a.version);
  const d = a.deps ?? {};
  const token = (d.keychain ?? keychainToken)("crates-io-token");
  const run = d.run ?? sh;
  // Which crate does this workspace have at this version? Without `-p`, cargo publishes whatever crate the directory is
  // (a workspace root publishes the first member), so the lead's `crate` argument chose nothing (#157).
  const metaText = d.meta ? d.meta() : run("cargo", ["metadata", "--no-deps", "--format-version", "1"], { cwd: a.workdir }).trim();
  let packages: Array<{ name?: string; version?: string; metadata?: { release?: { target?: unknown }; publish?: { target?: unknown } } }> = [];
  try { packages = (JSON.parse(metaText) as { packages?: Array<{ name?: string; version?: string; metadata?: { release?: { target?: unknown }; publish?: { target?: unknown } } }> }).packages ?? []; } catch { /* no metadata: -p still names the crate below */ }
  let target: string | undefined;
  if (packages.length) {
    const at = packages.find((p) => p.name === a.crate);
    if (!at) throw new Error(`refused: the workspace in ${a.workdir} has no package ${a.crate} (it has: ${packages.map((p) => p.name).filter(Boolean).join(", ")}): nothing is published`);
    if (at.version !== a.version) throw new Error(`refused: ${a.crate} in ${a.workdir} is ${at.version}, not ${a.version}: nothing is published`);
    // #169: an x86-only crate cannot pass cargo publish's verify on an aarch64 Mac. The target comes from the crate's own
    // metadata (`[package.metadata.release] target = "x86_64-unknown-linux-gnu"`), never from the caller's words; verify stays on.
    const t = at.metadata?.release?.target ?? at.metadata?.publish?.target;
    if (typeof t === "string" && /^[A-Za-z0-9_.-]+$/.test(t)) target = t;
  }
  return run("cargo", ["publish", "--locked", "-p", a.crate, ...(target ? ["--target", target] : [])], { cwd: a.workdir, env: { ...process.env, CARGO_REGISTRY_TOKEN: token } }).trim();
}

/** Does the published archive name the approved commit? The last check of the chain, and the one that catches a wrong tag. */
export async function verifyPublished(a: { crate: string; version: string; commit: string; deps?: PublishDeps }): Promise<{ ok: boolean; got?: string; why?: string }> {
  const d = a.deps ?? {};
  const get = d.fetchCrate ?? (async (crate, version) => {
    const res = await fetch(`https://static.crates.io/crates/${crate}/${crate}-${version}.crate`);
    if (!res.ok) throw new Error(`crates.io answered ${res.status} for ${crate} ${version}`);
    return Buffer.from(await res.arrayBuffer());
  });
  const tar = await get(a.crate, a.version).catch((e) => e as Error);
  if (tar instanceof Error) return { ok: false, why: tar.message };
  const sha = vcsSha(tar);
  if (!sha) return { ok: false, why: "the published archive has no .cargo_vcs_info.json (it was published from a directory that was not a git checkout)" };
  return sha.toLowerCase().startsWith(a.commit.toLowerCase().slice(0, 40)) || a.commit.toLowerCase().startsWith(sha.toLowerCase())
    ? { ok: true, got: sha }
    : { ok: false, got: sha, why: `the archive names ${sha}, not the approved ${a.commit}` };
}
