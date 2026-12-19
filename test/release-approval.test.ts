import { describe, expect, it } from "vitest";
import { approvalRefusal, orderFileOf } from "../src/release-approval.js";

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
    for (const crate of ["tenferro-core-ops", "tenferro-runtime", "tenferro-linalg"]) {
      expect(await approvalRefusal({ said, crate, version: "v0.15.0", tag: "v0.15.0" })).toBeUndefined();
    }
    expect(await approvalRefusal({ said, crate: "tenferro-mpi", version: "v0.15.0", tag: "v0.15.0" })).toMatch(/does not name tenferro-mpi/);
  });
});
