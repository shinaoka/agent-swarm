import { describe, expect, it } from "vitest";
import { HttpRegistry, type PackageRegistry } from "../src/github.js";
import { buildLeadTools, buildTools } from "../src/tools/index.js";
import { FakeGh, FakeMatrix, makeConfigDir, tmp } from "./helpers.js";
import { loadConfig } from "../src/config.js";
import { Memory } from "../src/memory.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ThreadLog } from "../src/matrix/threadlog.js";
import { systemClock } from "../src/util.js";
import type { LeadContext, ToolContext } from "../src/tools/context.js";

/** A registry of fixed versions, for the tool and the owner-message check. */
const registry = (versions: Array<{ version: string; publishedAt?: string }>, maxVersion?: string): PackageRegistry => ({
  published: async (_r, _n, v) => versions.some((x) => x.version === v),
  versions: async () => ({ ...(maxVersion ? { maxVersion } : {}), versions }),
});

function ctx(o: Partial<LeadContext> = {}): LeadContext {
  const cfg = loadConfig(makeConfigDir());
  const root = tmp();
  const memory = new Memory(root);
  memory.init();
  const gh = new FakeGh();
  return {
    cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r1", thread: "$t", replyRoom: "!owner:x",
    actor: "lead:demo", gh, reader: gh, repos: ["org/repo-a"], upstream: ["org/up"], scratchDir: tmp(),
    subagents: { start: async (a: { role: string }) => `sub-${a.role}` }, onOwnerReply: () => {}, ...o,
  } as any;
}
const tool = (c: LeadContext, name: string) => buildLeadTools(c).find((t) => t.name === name)!;

describe("HttpRegistry.versions reads the registries (#195)", () => {
  it("crates.io, npm and PyPI: latest version and publish times", async () => {
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async (url: any) => {
        const u = String(url);
        const body = u.includes("crates.io")
          ? { crate: { max_version: "0.21.0" }, versions: [{ num: "0.21.0", created_at: "2026-12-16T00:00:00Z" }, { num: "0.20.0", created_at: "2026-11-01T00:00:00Z", yanked: true }] }
          : u.includes("registry.npmjs.org")
            ? { "dist-tags": { latest: "2.0.0" }, time: { "2.0.0": "2026-01-02T00:00:00Z", "1.0.0": "2025-01-01T00:00:00Z" }, versions: { "1.0.0": {}, "2.0.0": {} } }
            : { info: { version: "1.2.3" }, releases: { "1.2.3": [{ upload_time_iso_8601: "2026-02-03T00:00:00Z" }] } };
        return { ok: true, json: async () => body } as any;
      }) as any;
      const r = new HttpRegistry();
      expect(await r.versions("crates.io", "t4a-gemm")).toMatchObject({ maxVersion: "0.21.0", versions: [{ version: "0.21.0", publishedAt: "2026-12-16T00:00:00Z" }, { version: "0.20.0", yanked: true }] });
      expect(await r.versions("npm", "pkg")).toMatchObject({ maxVersion: "2.0.0", versions: expect.arrayContaining([{ version: "1.0.0", publishedAt: "2025-01-01T00:00:00Z" }]) });
      expect(await r.versions("pypi", "pkg")).toMatchObject({ maxVersion: "1.2.3", versions: [{ version: "1.2.3", publishedAt: "2026-02-03T00:00:00Z" }] });
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("package_status answers 'is X Y published?' in one call (#195)", () => {
  const reg = registry([{ version: "0.21.0", publishedAt: "2026-12-16T00:00:00Z" }, { version: "0.20.0", publishedAt: "2026-11-01T00:00:00Z" }], "0.21.0");
  it("says PUBLISHED with the date for a version, NOT published for another, and lists versions", async () => {
    const c = ctx({ packages: reg });
    const yes = (await tool(c, "package_status").execute("id", { registry: "crates", name: "t4a-gemm", version: "0.21.0" })).content[0] as any;
    expect(yes.text).toContain("t4a-gemm 0.21.0 is PUBLISHED at 2026-12-16T00:00:00Z");
    expect(yes.text).toContain("latest 0.21.0");
    const no = (await tool(c, "package_status").execute("id", { registry: "crates", name: "t4a-gemm", version: "0.22.0" })).content[0] as any;
    expect(no.text).toContain("t4a-gemm 0.22.0 is NOT published (latest published: 0.21.0)");
    const listed = (await tool(c, "package_status").execute("id", { registry: "crates", name: "t4a-gemm" })).content[0] as any;
    expect(listed.text).toContain("- 0.21.0 published 2026-12-16T00:00:00Z");
    expect(listed.text).toContain("- 0.20.0 published 2026-11-01T00:00:00Z");
  });
  it("is on the superagent's tools too", () => {
    const cfg = loadConfig(makeConfigDir());
    const root = tmp();
    const memory = new Memory(root);
    memory.init();
    const c: ToolContext = { cfg, memory, ledger: new Ledger(root), matrix: new FakeMatrix(), threadLog: new ThreadLog(tmp()), clock: systemClock, runId: "r", scratchDir: tmp(), gh: {} as any, subagents: {} as any, onOwnerReply: () => {} };
    expect(buildTools(c).map((t) => t.name)).toContain("package_status");
  });
});

describe("the owner-message check refuses a publish approval that already happened (#195)", () => {
  const reg = registry([{ version: "0.21.0", publishedAt: "2026-12-16T00:00:00Z" }], "0.21.0");
  const send = (c: LeadContext, body: string) => tool(c, "matrix_send").execute("id", { room: "owner", body, mentions: [] }).then((r: any) => r.content[0].text);
  it("refuses 'can you approve publishing t4a-gemm 0.21.0?' with the publish date, even without a PR number", async () => {
    const c = ctx({ packages: reg });
    const out = await send(c, "Can you approve publishing t4a-gemm 0.21.0? The tag v0.21.0 is ready.");
    // #229: the refusal quotes the registry read that produced it (crate, version, latest)
    expect(out).toMatch(/^not sent: crates\.io has t4a-gemm 0\.21\.0 \(published 2026-12-16T00:00:00Z; the registry's latest is 0\.21\.0\)/);
    expect((c.matrix as FakeMatrix).sent).toHaveLength(0);
  });
  it("lets a report about the published version through, and an ask about an unpublished version", async () => {
    const c = ctx({ packages: reg });
    expect(await send(c, "t4a-gemm 0.21.0 は 2026-12-16 に公開済みです。")).toMatch(/^sent /);
    expect(await send(c, "Can you approve publishing t4a-gemm 0.22.0?")).toMatch(/^sent /);
    expect((c.matrix as FakeMatrix).sent).toHaveLength(2);
  });
});

describe("a publish approval needs its package_published step and settles at once if published (#195)", () => {
  const plan = (approval: { name: string; version: string; after?: number }) => ({
    title: `publish ${approval.name} ${approval.version}`,
    steps: [
      { key: "yes", title: `${approval.name} ${approval.version}: record the owner's yes for the publish`, notes: "a publish is the lead's crate_publish, not a worker", done_when: { type: "owner_confirms" } },
      { key: "pub", title: `crate_publish ${approval.name} ${approval.version} from the tag`, ...(approval.after ? { after: ["yes"] } : {}), done_when: { type: "package_published", registry: "crates", name: approval.name, version: approval.version } },
    ],
  });
  it("settles an already-published version and its owner_confirms at plan time", async () => {
    const c = ctx({ packages: registry([{ version: "0.21.0", publishedAt: "2026-12-16T00:00:00Z" }], "0.21.0") });
    const out = (await tool(c, "task_plan").execute("id", plan({ name: "t4a-gemm", version: "0.21.0", after: 1 }))).content[0] as any;
    expect(out.text).toContain("settled at once");
    expect(out.text).toContain("already published: done");
    expect(out.text).toContain("the publish approval is moot");
    expect(c.ledger.step("p1.1")!.state).toBe("done");
    expect(c.ledger.step("p1.2")!.state).toBe("done");
  });
  it("refuses a crate_publish approval with no package_published step for the same crate and version", async () => {
    const c = ctx({ packages: registry([]) });
    const bad = {
      title: "publish t4a-gemm 0.21.0",
      steps: [{ title: "t4a-gemm 0.21.0: record the owner's yes for the publish", notes: "crate_publish after the yes", done_when: { type: "owner_confirms" } }],
    };
    await expect(tool(c, "task_plan").execute("id", bad)).rejects.toThrow(/names crate_publish but this plan has no step done_when: package_published for t4a-gemm 0\.21\.0/);
  });
  it("leaves an unpublished version to the ordinary check", async () => {
    const c = ctx({ packages: registry([{ version: "0.20.0", publishedAt: "2026-11-01T00:00:00Z" }], "0.20.0") });
    const out = (await tool(c, "task_plan").execute("id", plan({ name: "t4a-gemm", version: "0.22.0", after: 1 }))).content[0] as any;
    expect(out.text).not.toContain("settled at once");
    expect(c.ledger.step("p1.1")!.state).not.toBe("done");
    expect(c.ledger.step("p1.2")!.state).not.toBe("done");
  });
});


describe("a label next to a version is not a crate name (#229)", () => {
  const reg = registry([{ version: "0.1.0", publishedAt: "2026-12-21T07:02:21Z" }], "0.1.0");
  const send = (c: LeadContext, body: string) => tool(c, "matrix_send").execute("id", { room: "owner", body, mentions: [] }).then((r: any) => r.content[0].text);
  it("an ask that quotes package_status ('latest 0.1.0 … 0.1.1 not published') is sent, not refused", async () => {
    const c = ctx({ packages: reg });
    const body = "t4a-hip-runtime 0.1.1 の公開承認をお願いします。package_status では latest 0.1.0（公開済み）、0.1.1 は未公開です。";
    expect(await send(c, body)).toMatch(/^sent /);
  });
  it("the same ask about a published pair is still refused, naming the crate and version that were read", async () => {
    const c = ctx({ packages: reg });
    const out = await send(c, "Can you approve publishing t4a-hip-runtime 0.1.0? latest 0.1.0 is on the registry.");
    expect(out).toMatch(/^not sent: crates\.io has t4a-hip-runtime 0\.1\.0/);
  });
});
