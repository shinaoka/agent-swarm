import { describe, expect, it } from "vitest";
import { approvalItems, approvalRefusal, approvalTextFor, crateCountInfo, orderFileOf, rangeOf } from "../src/release-approval.js";
import { Ledger } from "../src/ledger/ledger.js";
import { tmp } from "./helpers.js";

describe("a release confirmation covers a crate by name, or by the publication order at the tag (#157)", () => {
  const order = "cbrng\ntenferro-core-ops\ntenferro-linalg\n";

  it("accepts a crate the owner names, and refuses one it does not", async () => {
    expect(await approvalRefusal({ said: "publish cbrng 0.14.0", crate: "cbrng", version: "0.14.0", tag: "v0.14.0" })).toBeUndefined();
    expect(await approvalRefusal({ said: "publish cbrng 0.14.0", crate: "tenferro-linalg", version: "0.14.0", tag: "v0.14.0" }))
      .toMatch(/does not name tenferro-linalg/);
    // the version is always required
    expect(await approvalRefusal({ said: "publish cbrng", crate: "cbrng", version: "0.14.0", tag: "v0.14.0" }))
      .toMatch(/does not name the version/);
  });

  it("accepts a middle crate when the message names the order file at the tag, and refuses one outside it", async () => {
    const said = "publish the release 0.14.0 in the order of scripts/release-order.txt at the tag v0.14.0";
    expect(orderFileOf(said)).toBe("scripts/release-order.txt");
    const readFile = async (path: string) => (path === "scripts/release-order.txt" ? order : undefined);
    expect(await approvalRefusal({ said, crate: "tenferro-core-ops", version: "0.14.0", tag: "v0.14.0", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "docker-images", version: "0.14.0", tag: "v0.14.0", readFile }))
      .toMatch(/not in that order at v0.14.0/);
  });
});


describe("a range with exceptions, and an order file that lists the crates (#201)", () => {
  const md = "## Phase 3\n   cbrng\n   tenferro-core-ops\n   tenferro-mpi\n   tenferro-internal-extension-macros\n   tenferro-linalg\n   tenferro-extra\n";
  const script = "#!/usr/bin/env python3\nimport sys\nCRATES_IO_API = 'x'\n";
  const saidPy = "tenferro-rs v0.15.0 (9ddd2c10) を scripts/release-publish.py の順に 17 crate publish してよい（mpi / mpi-capi / hdf5 は除く）。cbrng から tenferro-linalg まで、workdir は ~/swarm/release/tenferro-rs-v0.15.0。";
  const approved = (crate: string, file: string, body: string | undefined) => approvalRefusal({ said: `${saidPy.replace("scripts/release-publish.py", file)}`, crate, version: "v0.15.0", tag: "v0.15.0", readFile: async (p) => (p === file ? body : undefined) });

  it("recognises the Japanese order file and the range; exceptions win; outside the range is refused", async () => {
    expect(orderFileOf(saidPy)).toBe("scripts/release-publish.py");
    expect(orderFileOf("tenferro-rs v0.15.0 を ai/contribution-workflows/release-publish.md Phase 3 の順に publish")).toBe("ai/contribution-workflows/release-publish.md");
    expect(await approved("cbrng", "ai/contribution-workflows/release-publish.md", md)).toBeUndefined();
    expect(await approved("tenferro-core-ops", "ai/contribution-workflows/release-publish.md", md)).toBeUndefined();
    expect(await approved("tenferro-mpi", "ai/contribution-workflows/release-publish.md", md)).toMatch(/excepts tenferro-mpi/);
    expect(await approved("tenferro-extra", "ai/contribution-workflows/release-publish.md", md)).toMatch(/outside that range/);
  });

  it("refuses every crate — the range start too — when the named order file lists no crate names", async () => {
    for (const crate of ["cbrng", "tenferro-core-ops", "tenferro-linalg"]) {
      expect(await approved(crate, "scripts/release-publish.py", script)).toMatch(/lists no crate names to resolve the range/);
    }
    // no order file at all: also refused before the first crate
    const said = "tenferro-rs v0.15.0 の 17 crate（cbrng〜tenferro-linalg、mpi / mpi-capi / hdf5 除く）を publish してよい";
    expect(await approvalRefusal({ said, crate: "cbrng", version: "v0.15.0", tag: "v0.15.0" })).toMatch(/no publication-order file at v0.15.0 to resolve it/);
  });

  it("accepts the owner's complete crate list even without reading the order file", async () => {
    const said = "p620.32: tenferro-rs v0.15.0 の残り 16 crate（tenferro-core-ops, tenferro-internal-extension-macros, tenferro-tensor-core, tenferro-tensor, tenferro-cpu-basic, tenferro-internal-cpu-kernels, tenferro-cpu-fused, tenferro-internal-ops, tenferro-runtime, tenferro-cpu, tenferro-gpu, tenferro-xla, tenferro-ad, tenferro-einsum, tenferro-fft, tenferro-linalg）を ai/contribution-workflows/release-publish.md Phase 3 の順に publish してよい";
    expect(orderFileOf(said)).toBe("ai/contribution-workflows/release-publish.md");
    const named = ["tenferro-core-ops", "tenferro-internal-extension-macros", "tenferro-tensor-core", "tenferro-tensor", "tenferro-cpu-basic", "tenferro-internal-cpu-kernels", "tenferro-cpu-fused", "tenferro-internal-ops", "tenferro-runtime", "tenferro-cpu", "tenferro-gpu", "tenferro-xla", "tenferro-ad", "tenferro-einsum", "tenferro-fft", "tenferro-linalg"];
    // 17 workspace crates at 0.15.0 (the 16 named + the excepted tenferro-mpi): the message lists the 16 by name, so it is
    // an explicit-list approval (its "残り 16" is not the workspace total).
    const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${[...named, "tenferro-mpi"].map((n) => `"${n}"`).join(", ")}]\n` };
    for (const n of [...named, "tenferro-mpi"]) files[`${n}/Cargo.toml`] = `[package]\nname = "${n}"\nversion = "0.15.0"\n`;
    const readFile = async (path: string) => files[path];
    for (const crate of ["tenferro-core-ops", "tenferro-runtime", "tenferro-linalg"]) {
      expect(await approvalRefusal({ said, crate, version: "v0.15.0", tag: "v0.15.0", repo: "tensor4all/tenferro-rs", readFile })).toBeUndefined();
    }
    expect(await approvalRefusal({ said, crate: "tenferro-mpi", version: "v0.15.0", tag: "v0.15.0", repo: "tensor4all/tenferro-rs", readFile })).toMatch(/does not name tenferro-mpi/);
  });
});


describe("a release approved by its name and a count resolves the crate set from the tag (#207)", () => {
  const ws = (version: string, members: Array<[string, string, string?]>) => {
    const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${members.map(([p]) => `"${p}"`).join(", ")}]\n` };
    for (const [path, name, extra] of members) files[`${path}/Cargo.toml`] = `[package]\nname = "${name}"\nversion = "${version}"\n${extra ?? ""}`;
    return async (p: string) => files[p];
  };
  const seven = ["gemm", "gemm-common", "gemm-f16", "gemm-f32", "gemm-f64", "gemm-c32", "gemm-c64"];
  const t4a = (omit: string[] = []) => ws("0.22.0", seven.map((m) => [m, m === "gemm" ? "t4a-gemm" : `t4a-${m}`, omit.includes(m) ? "publish = false\n" : ""] as [string, string, string?]));

  it("passes every crate at the tag for 't4a-gemm 0.22.0（7 crate）の publish を承認'", async () => {
    const said = "t4a-gemm 0.22.0（7 crate）の publish を承認";
    const readFile = t4a();
    for (const crate of ["t4a-gemm", "t4a-gemm-common", "t4a-gemm-f16", "t4a-gemm-c32", "t4a-gemm-c64"]) {
      expect(await approvalRefusal({ said, crate, version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile })).toBeUndefined();
    }
  });

  it("refuses the whole release when the tag has a different number of publishable crates, listing the names", async () => {
    const said = "t4a-gemm 0.22.0（7 crate）の publish を承認";
    // gemm-c64 says publish = false: six publishable crates, not seven
    const readFile = t4a(["gemm-c64"]);
    const r = await approvalRefusal({ said, crate: "t4a-gemm", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile });
    expect(r).toMatch(/says 7 crate\(s\) at 0\.22\.0, but the workspace at v0\.22\.0 has 6 publishable crate\(s\)/);
    expect(r).toContain("t4a-gemm-common");
    expect(r).not.toContain("t4a-gemm-c64");
  });

  it("accepts the repository name and the version without a count, and a single-package repository", async () => {
    const readFile = t4a();
    expect(await approvalRefusal({ said: "t4a-gemm 0.22.0 を publish してよい", crate: "t4a-gemm-f32", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said: "t4a-gemm 0.22.0 を publish してよい", crate: "t4a-gemm-extra", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile }))
      .toMatch(/publishes these crate\(s\) at 0\.22\.0: .*t4a-gemm-c64; t4a-gemm-extra is not one of them/);
    const hostbuf = async (p: string) => (p === "Cargo.toml" ? "[package]\nname = \"hostbuf\"\nversion = \"0.1.1\"\n" : undefined);
    expect(await approvalRefusal({ said: "hostbuf-rs 0.1.1 を publish してよい", crate: "hostbuf", version: "0.1.1", tag: "v0.1.1", repo: "tensor4all/hostbuf-rs", readFile: hostbuf })).toBeUndefined();
  });

  it("reports a workspace it cannot resolve instead of guessing", async () => {
    const r = await approvalRefusal({ said: "t4a-gemm 0.22.0 を publish してよい", crate: "t4a-gemm-f32", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm" });
    expect(r).toMatch(/crate set could not be resolved there/);
    const glob = async (p: string) => (p === "Cargo.toml" ? "[workspace]\nmembers = [\"crates/*\"]\n" : undefined);
    expect(await approvalRefusal({ said: "t4a-gemm 0.22.0 を publish してよい", crate: "t4a-gemm-f32", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile: glob }))
      .toMatch(/is a glob: the crate set cannot be resolved/);
  });
});


describe("a failed read names the ref it read (#208)", () => {
  const said = "t4a-gemm 0.22.0 を publish してよい";
  it("says which ref (and tag) the reader returned nothing for, or threw at", async () => {
    const none = async (_p: string) => undefined;
    const a = await approvalRefusal({ said, crate: "t4a-gemm-common", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", ref: "5a2f97a3", readFile: none });
    expect(a).toMatch(/no Cargo\.toml was read at 5a2f97a3 \(tag v0\.22\.0\)/);
    const throws = async (_p: string) => { throw new Error("gh: HTTP 404"); };
    const b = await approvalRefusal({ said, crate: "t4a-gemm-common", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", ref: "5a2f97a3", readFile: throws });
    expect(b).toMatch(/Cargo\.toml could not be read or parsed at 5a2f97a3 \(tag v0\.22\.0\): gh: HTTP 404/);
  });
});


describe("one owner message with several approvals is read item by item (#210)", () => {
  const ws = (version: string, members: Array<[string, string]>) => {
    const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${members.map(([p]) => `"${p}"`).join(", ")}]\n` };
    for (const [path, name] of members) files[`${path}/Cargo.toml`] = `[package]\nname = "${name}"\nversion = "${version}"\n`;
    return async (p: string) => files[p];
  };

  it("splits lines and top-level items, keeping a parenthetical list in its item", () => {
    const morning = "p775.2: t4a-cuda-kernels 0.7.0（t4a-cuda-kernels の 1 crate、tag v0.7.0 = 5a2f97a3）の publish を承認。\np764.10: t4a-gemm 0.22.0（7 crate、公開済み、tag v0.22.0 = 6ce0eafc）の publish を承認。";
    const items = approvalItems(morning);
    expect(items).toHaveLength(2);
    expect(approvalTextFor(morning, "t4a-gemm", "tensor4all/t4a-gemm")).toContain("7 crate");
    expect(approvalTextFor(morning, "t4a-cuda-kernels", "tensor4all/t4a-cuda-kernels")).toContain("1 crate");
  });

  it("checks the t4a-gemm line of a three-release approval against the gemm workspace, not the first line's count/tag", async () => {
    const morning = "p775.2: t4a-cuda-kernels 0.7.0（t4a-cuda-kernels の 1 crate、tag v0.7.0 = 5a2f97a3）の publish を承認。\np763.9: cpueinsum 0.21.0（cpueinsum と cpueinsum-blas の 2 crate）の publish を承認。\np764.10: t4a-gemm 0.22.0（7 crate、公開済み、tag v0.22.0 = 6ce0eafc）の publish を承認。";
    const gemmWs = ws("0.22.0", ["gemm", "gemm-common", "gemm-f16", "gemm-f32", "gemm-f64", "gemm-c32", "gemm-c64"].map((m) => [m, m === "gemm" ? "t4a-gemm" : `t4a-${m}`]));
    expect(await approvalRefusal({ said: morning, crate: "t4a-gemm-common", version: "0.22.0", tag: "v0.22.0", repo: "tensor4all/t4a-gemm", readFile: gemmWs })).toBeUndefined();
    const cudaWs = async (p: string) => (p === "Cargo.toml" ? "[package]\nname = \"t4a-cuda-kernels\"\nversion = \"0.7.0\"\n" : undefined);
    expect(await approvalRefusal({ said: morning, crate: "t4a-cuda-kernels", version: "0.7.0", tag: "v0.7.0", repo: "tensor4all/t4a-cuda-kernels", readFile: cudaWs })).toBeUndefined();
  });

  it("reads the resume line '…、t4a-cuda-kernels 0.7.0' on its own: no v0.15.1 tag and no 14-crate count leak", async () => {
    const resume = "owner より: agent-swarm #208 は修正・配備済みです（e831646、13:07 再起動）。待機をやめて publish を再開してください: tenferro-rs 0.15.1 の 14 crate（p766.14、tag v0.15.1 = 4a9a7fdca8）、t4a-gemm 0.22.0 の 7 crate、t4a-cuda-kernels 0.7.0。承認・tag はそのまま。";
    const cudaWs = async (p: string) => (p === "Cargo.toml" ? "[package]\nname = \"t4a-cuda-kernels\"\nversion = \"0.7.0\"\n" : undefined);
    const r = await approvalRefusal({ said: resume, crate: "t4a-cuda-kernels", version: "0.7.0", tag: "v0.7.0", repo: "tensor4all/t4a-cuda-kernels", readFile: cudaWs });
    expect(r).toBeUndefined();
    expect(approvalTextFor(resume, "t4a-cuda-kernels", "tensor4all/t4a-cuda-kernels")).toBe("t4a-cuda-kernels 0.7.0");
  });

  it("does not coerce an inherited member version (version.workspace = true) to a string", async () => {
    const files: Record<string, string> = {
      "Cargo.toml": "[workspace]\nmembers = [\"crates/a\", \"crates/b\", \"crates/c\"]\n[workspace.package]\nversion = \"0.15.1\"\n",
      "crates/a/Cargo.toml": "[package]\nname = \"crate-a\"\nversion.workspace = true\n",
      "crates/b/Cargo.toml": "[package]\nname = \"crate-b\"\nversion = \"0.15.1\"\n",
      "crates/c/Cargo.toml": "[package]\nname = \"crate-c\"\nversion = \"0.15.1\"\npublish = false\n",
    };
    const said = "tenferro-rs 0.15.1 の 2 crate を publish してよい";
    const readFile = async (p: string) => files[p];
    expect(await approvalRefusal({ said, crate: "crate-a", version: "0.15.1", tag: "v0.15.1", repo: "tensor4all/tenferro-rs", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "crate-b", version: "0.15.1", tag: "v0.15.1", repo: "tensor4all/tenferro-rs", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "crate-c", version: "0.15.1", tag: "v0.15.1", repo: "tensor4all/tenferro-rs", readFile }))
      .toMatch(/publishes these crate\(s\) at 0\.15\.1: crate-a, crate-b; crate-c is not one of them/);
  });

  it("treats 出さない as an exception too", async () => {
    const said = "tenferro-rs 0.15.1 の 14 crate を publish してよい（tenferro-hdf5 / tenferro-mpi は出さない）";
    expect(await approvalRefusal({ said, crate: "tenferro-hdf5", version: "0.15.1", tag: "v0.15.1", repo: "tensor4all/tenferro-rs" }))
      .toMatch(/excepts tenferro-hdf5/);
  });
});


describe("a count from a clause about another version is not this release's count (#211)", () => {
  const ws = async (p: string) => {
    const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${["gemm", "gemm-common", "gemm-f16", "gemm-f32", "gemm-f64", "gemm-c32", "gemm-c64"].map((m) => `"${m}"`).join(", ")}]\n` };
    for (const m of ["gemm", "gemm-common", "gemm-f16", "gemm-f32", "gemm-f64", "gemm-c32", "gemm-c64"]) {
      files[`${m}/Cargo.toml`] = `[package]\nname = "${m === "gemm" ? "t4a-gemm" : `t4a-${m}`}"\nversion = "${m === "gemm" ? "0.22.1" : "0.22.0"}"\n`;
    }
    return files[p];
  };
  const said = "p720.2: t4a-gemm 0.22.1（t4a-gemm の 1 crate）の publish を承認。手順: (1) bump PR（gemm/Cargo.toml の t4a-gemm だけ 0.22.0 → 0.22.1、他の 6 crate は 0.22.0 のまま）を merge、(2) tag v0.22.1 をその bump PR の merge commit に打つ（779c3f85 ではない）、(3) その tag からの clean checkout で t4a-gemm 0.22.1 を crate_publish。";

  it("passes the real 0.22.1 approval: 6 crate belongs to 'the others stay at 0.22.0'", async () => {
    expect(await approvalRefusal({ said, crate: "t4a-gemm", version: "0.22.1", tag: "v0.22.1", repo: "tensor4all/t4a-gemm", readFile: ws })).toBeUndefined();
  });

  it("still refuses a message that really says 6 crates at 0.22.1", async () => {
    const bad = "t4a-gemm 0.22.1（6 crate）を publish してよい";
    const r = await approvalRefusal({ said: bad, crate: "t4a-gemm", version: "0.22.1", tag: "v0.22.1", repo: "tensor4all/t4a-gemm", readFile: ws });
    expect(r).toMatch(/says 6 crate\(s\) at 0\.22\.1, but the workspace at v0\.22\.1 has 1 publishable/);
  });

  it("ignores a count whose clause says the crates stay, and refuses conflicting counts of the same version", () => {
    expect(crateCountInfo("t4a-gemm 0.22.1 を publish（6 crate は stay at 0.22.1）", "0.22.1").used).toBeUndefined();
    const conflict = crateCountInfo("t4a-gemm 0.22.1 の 2 crate を publish、同じく 0.22.1 の 3 crate", "0.22.1");
    expect(conflict.used).toBeUndefined();
    expect(conflict.conflict).toMatch(/several crate counts for 0\.22\.1/);
    expect(conflict.conflict).toContain("2 crate in");
    expect(conflict.conflict).toContain("3 crate in");
    // the version-adjacent count wins over one from another version
    expect(crateCountInfo("t4a-gemm 0.22.1 の 1 crate（他の 6 crate は 0.22.0 のまま）", "0.22.1").used).toBe(1);
  });
});


describe("a bare から is not a range, and an explicit crate list wins (#220, #221)", () => {
  const ten = ["tenferro-einsum", "tenferro-fft", "tenferro-krylov", "tenferro-nn", "tenferro-special", "tenferro-ext-tropical", "tsci-integrate", "tsci-interpolate", "tsci-optimize", "tsci-specials"];
  const said = `tenferro-sci-rs 0.17.0 の公開を承認します。対象は次の 10 crate のみ、0.17.0:\n${ten.slice(0, 5).join("、")}、\n${ten.slice(5).join("、")}。\n公開を crates.io で確認したら、すぐに tensor4all/tenferro-rs から tenferro-fft / tenferro-einsum / tenferro-ext-tropical を消す片付け PR を 1 本。`;
  const files: Record<string, string> = { "Cargo.toml": `[workspace]\nmembers = [${ten.map((n) => `"${n}"`).join(", ")}]\n` };
  for (const n of ten) files[`${n}/Cargo.toml`] = `[package]\nname = "${n}"\nversion = "0.17.0"\n`;
  const readFile = async (p: string) => files[p];

  it("recognises a range written with まで and not a bare から", () => {
    expect(rangeOf("cbrng から tenferro-linalg まで")).toEqual({ from: "cbrng", to: "tenferro-linalg", text: "cbrng から tenferro-linalg まで" });
    expect(rangeOf("cbrng から tenferro-linalg")).toBeUndefined();
    expect(rangeOf("…すぐに tensor4all/tenferro-rs から tenferro-fft / tenferro-einsum を消す…")).toBeUndefined();
  });

  it("covers every crate explicitly named on 、-separated lines despite the から sentence about another repository", async () => {
    for (const crate of ten) expect(await approvalRefusal({ said, crate, version: "0.17.0", tag: "v0.17.0", repo: "tensor4all/tenferro-sci-rs", readFile })).toBeUndefined();
  });

  it("lets an explicit name win over an unrelated X から Y まで elsewhere in the message", async () => {
    const s2 = "cbrng, tenferro-linalg, tenferro-mpi を 0.15.0 で publish してよい。別件: foo から bar まで";
    expect(await approvalRefusal({ said: s2, crate: "tenferro-linalg", version: "0.15.0", tag: "v0.15.0" })).toBeUndefined();
  });

  it("names the matched range phrase in the refusal", async () => {
    const r = await approvalRefusal({ said: "cbrng から tenferro-linalg まで を 0.15.0 で publish してよい", crate: "tenferro-linalg", version: "0.15.0", tag: "v0.15.0" });
    expect(r).toMatch(/matched "cbrng から tenferro-linalg まで"/);
  });
});


describe("a null-prototype TOML table is never coerced to a string (#234)", () => {
  it("resolves the crate set when members inherit version and publish, and never throws", async () => {
    // smol-toml hands tables as null-prototype objects; `String()` on one throws "Cannot convert object to primitive value"
    const files: Record<string, string> = {
      "Cargo.toml": `[workspace]\nmembers = ["a/core", "b/runtime"]\n[workspace.package]\nversion = "0.18.1"\n`,
      "a/core/Cargo.toml": `[package]\nname = "tcontract-core"\nversion.workspace = true\npublish.workspace = true\n`,
      "b/runtime/Cargo.toml": `[package]\nname = "tcontract-runtime"\nversion = "0.18.1"\n`,
    };
    const readFile = async (p: string) => files[p];
    const said = "tcontract-rs 0.18.1 の 2 crate を publish してよい";
    expect(await approvalRefusal({ said, crate: "tcontract-core", version: "0.18.1", tag: "v0.18.1", repo: "tensor4all/tcontract-rs", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "tcontract-runtime", version: "0.18.1", tag: "v0.18.1", repo: "tensor4all/tcontract-rs", readFile })).toBeUndefined();
    // a crate that is not in the set is refused (not an exception)
    expect(await approvalRefusal({ said, crate: "tcontract-other", version: "0.18.1", tag: "v0.18.1", repo: "tensor4all/tcontract-rs", readFile }))
      .toMatch(/is not one of them|does not name tcontract-other/);
  });

  it("a member whose publish table is inherited counts as published, and a literal publish = false does not", async () => {
    const files: Record<string, string> = {
      "Cargo.toml": `[workspace]\nmembers = ["a/one", "a/two", "a/three"]\n`,
      "a/one/Cargo.toml": `[package]\nname = "one"\nversion = "0.2.0"\npublish.workspace = true\n`,
      "a/two/Cargo.toml": `[package]\nname = "two"\nversion = "0.2.0"\npublish = false\n`,
      "a/three/Cargo.toml": `[package]\nname = "three"\nversion = "0.2.0"\n`,
    };
    const readFile = async (p: string) => files[p];
    const said = "0.2.0 の crate を publish してよい（2 crate）";
    expect(await approvalRefusal({ said, crate: "one", version: "0.2.0", tag: "v0.2.0", repo: "org/repo", readFile })).toBeUndefined();
    expect(await approvalRefusal({ said, crate: "two", version: "0.2.0", tag: "v0.2.0", repo: "org/repo", readFile })).toMatch(/not one of them|does not name two/);
  });
});

describe("a workspace release is approved by naming one of its crates (#270)", () => {
  it("the owner's message names two crates of the workspace at the version: the approval step is confirmed", () => {
    const l = new Ledger(tmp(), () => new Date("2026-12-25T00:00:00Z"), { scope: "lead:core" });
    const publish = (crate: string) => ({ title: `publish ${crate}`, after: ["a"], done_when: { type: "package_published" as const, registry: "crates" as const, name: crate, version: "0.18.0", repo: "tensor4all/tenferro-sci-rs" } });
    l.createPlan({ title: "tenferro-sci-rs 0.18.0", steps: [
      { key: "a", title: "owner approves the release", done_when: { type: "owner_confirms" } },
      { key: "b", ...publish("tenferro-einsum") },
      { key: "c", ...publish("tenferro-sci-rs") },
      { key: "d", ...publish("tenferro-tensor-core") },
    ] }, "lead:core");
    l.ownerEvents = () => true;
    l.ownerEventLookup = () => ({ time: "2026-12-25T01:00:00Z", body: "tenferro-einsum 0.18.0 と tenferro-sci-rs 0.18.0 を公開してよい" });
    const done = l.confirmByOwner(l.steps()[0].id, "$ev");
    expect(done.state).toBe("done");
    expect(String(done.done_when.type)).toBe("owner_confirms");
  });
});

describe("a confirmation is never a TypeError (#282)", () => {
  it("a publish step with no version does not crash matching; the plan's thread still binds", () => {
    const l = new Ledger(tmp(), () => new Date("2026-12-25T12:00:00Z"), { scope: "sa" });
    l.createPlan({ title: "x", steps: [
      { key: "a", title: "owner decides", done_when: { type: "owner_confirms" } },
      // a malformed publish step (no version): the matcher must not call .replace on undefined
      { key: "b", title: "publish", after: ["a"], done_when: { type: "package_published", registry: "crates", name: "tenferro-fft", version: "" } },
    ] }, "superagent");
    l.ownerEvents = () => true;
    // the message names the step, so the plan's malformed publish cannot be reached through a name match; the point is that
    // no matcher throws a TypeError on it
    l.ownerEventLookup = () => ({ time: "2026-12-25T13:00:00Z", body: "p1.1 ok, publish it" });
    expect(() => l.confirmByOwner(l.steps()[0].id, "$ev")).not.toThrow();
    expect(l.step(l.steps()[0].id)!.state).toBe("done");
  });
  it("a step without a condition is refused when it is created, naming the field", () => {
    const l = new Ledger(tmp(), () => new Date("2026-12-25T12:00:00Z"), { scope: "sa" });
    expect(() => l.createPlan({ title: "y", steps: [{ title: "no condition" as any }] }, "superagent")).toThrow(/needs done_when/);
  });
});
