import { describe, expect, it } from "vitest";
import { verifyCarry } from "../src/carry.js";

const OLD = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const NEW = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const MAIN = "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3";
const BASE = "d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4";
const f = (filename: string, additions = 1, deletions = 0, status = "modified", sha?: string) => ({ filename, status, additions, deletions, changes: additions + deletions, ...(sha ? { sha } : {}) });
type Cmp = { status: string; mergeBase?: string; files: ReturnType<typeof f>[] };
const ghOf = (commits: Record<string, { sha: string; parents: string[] }>, compares: Record<string, Cmp>) => ({
  commitParents: async (_r: string, ref: string) => { const c = commits[ref]; if (!c) throw new Error(`no commit ${ref}`); return c; },
  compare: async (_r: string, base: string, head: string) => { const c = compares[`${base}...${head}`]; if (!c) throw new Error(`no compare ${base}...${head}`); return c; },
});
const cleanMerge = (over: { commits?: Record<string, { sha: string; parents: string[] }>; compares?: Record<string, Cmp> } = {}) => ghOf(
  { [OLD]: { sha: OLD, parents: [BASE] }, [MAIN]: { sha: MAIN, parents: [BASE] }, [NEW]: { sha: NEW, parents: [OLD, MAIN] }, ...(over.commits ?? {}) },
  {
    [`${OLD}...${NEW}`]: { status: "ahead", files: [f("CHANGELOG.md", 2, 0, "modified", "blob-main")] },
    [`${MAIN}...main`]: { status: "ahead", files: [] },
    [`${MAIN}...${OLD}`]: { status: "diverged", mergeBase: BASE, files: [] },
    [`${BASE}...${OLD}`]: { status: "ahead", files: [f("src/x.ts", 5, 0, "modified", "blob-pr")] },
    [`${BASE}...${MAIN}`]: { status: "ahead", files: [f("CHANGELOG.md", 2, 0, "modified", "blob-main")] },
    ...(over.compares ?? {}),
  },
);

describe("a carried verdict is checked against the commits (#172)", () => {
  it("rule 1 merge-of-main: accepts a clean merge of the base branch", async () => {
    const r = await verifyCarry({ gh: cleanMerge(), repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: true });
    expect(r).toMatchObject({ ok: true, rule: "merge-of-main" });
  });

  it("rule 1 refuses a main merge that resolved a conflict: a file both sides changed, or a merged blob unlike main's", async () => {
    const overlap = cleanMerge({ compares: { [`${BASE}...${MAIN}`]: { status: "ahead", files: [f("src/x.ts", 1, 0, "modified", "blob-main-x")] }, [`${OLD}...${NEW}`]: { status: "ahead", files: [f("src/x.ts", 1, 0, "modified", "blob-main-x")] } } });
    expect(await verifyCarry({ gh: overlap, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/also changed|conflict/) });
    const resolved = cleanMerge({ compares: { [`${OLD}...${NEW}`]: { status: "ahead", files: [f("CHANGELOG.md", 2, 0, "modified", "blob-hand-resolved")] } } });
    expect(await verifyCarry({ gh: resolved, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/differs from main|resolved/) });
    // not a merge commit at all
    const notMerge = cleanMerge({ commits: { [NEW]: { sha: NEW, parents: [OLD] } } });
    expect(await verifyCarry({ gh: notMerge, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/not a merge commit/) });
    // the second parent is not on the base branch
    const other = cleanMerge({ compares: { [`${MAIN}...main`]: { status: "diverged", files: [] } } });
    expect(await verifyCarry({ gh: other, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/not on main/) });
  });

  it("rule 2 docs-only accepts docs/changelog files and refuses anything else", async () => {
    const docsGh = ghOf({ [OLD]: { sha: OLD, parents: [] }, [NEW]: { sha: NEW, parents: [OLD] } }, { [`${OLD}...${NEW}`]: { status: "ahead", files: [f("README.md"), f("docs/guide.md"), f("CHANGELOG.md")] } });
    expect(await verifyCarry({ gh: docsGh, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "docs-only" }, oldApprove: true })).toMatchObject({ ok: true });
    const codeGh = ghOf({ [OLD]: { sha: OLD, parents: [] }, [NEW]: { sha: NEW, parents: [OLD] } }, { [`${OLD}...${NEW}`]: { status: "ahead", files: [f("README.md"), f("src/lib.rs")] } });
    expect(await verifyCarry({ gh: codeGh, repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "docs-only" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/not docs-only/) });
  });

  it("rule 3 diff-checked accepts a small lead-checked diff, refuses over 30 lines, a new file, or an unnamed checker", async () => {
    const small = (files: ReturnType<typeof f>[]) => ghOf({ [OLD]: { sha: OLD, parents: [] }, [NEW]: { sha: NEW, parents: [OLD] } }, { [`${OLD}...${NEW}`]: { status: "ahead", files } });
    expect(await verifyCarry({ gh: small([f("src/x.ts", 10, 5), f("README.md", 2, 0)]), repo: "o/r", newHead: NEW, carry: { from: OLD, rule: "diff-checked", checkedBy: "lead-a" }, oldApprove: true })).toMatchObject({ ok: true });
    expect(await verifyCarry({ gh: small([f("src/x.ts", 20, 15)]), repo: "o/r", newHead: NEW, carry: { from: OLD, rule: "diff-checked", checkedBy: "lead-a" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/over the cap of 30/) });
    expect(await verifyCarry({ gh: small([f("src/new.ts", 1, 0, "added")]), repo: "o/r", newHead: NEW, carry: { from: OLD, rule: "diff-checked", checkedBy: "lead-a" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/adds file/) });
    expect(await verifyCarry({ gh: small([f("src/x.ts", 1, 1)]), repo: "o/r", newHead: NEW, carry: { from: OLD, rule: "diff-checked" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/must name who checked/) });
  });

  it("refuses a carry with no earlier verdict and one whose reviewed head is not an ancestor", async () => {
    expect(await verifyCarry({ gh: cleanMerge(), repo: "o/r", base: "main", newHead: NEW, carry: { from: OLD, rule: "merge-of-main" }, oldApprove: false })).toMatchObject({ ok: false, why: expect.stringMatching(/no APPROVE verdict/) });
    const diverged = ghOf({ [OLD]: { sha: OLD, parents: [] }, [NEW]: { sha: NEW, parents: [OLD] } }, { [`${OLD}...${NEW}`]: { status: "diverged", files: [] } });
    expect(await verifyCarry({ gh: diverged, repo: "o/r", newHead: NEW, carry: { from: OLD, rule: "docs-only" }, oldApprove: true })).toMatchObject({ ok: false, why: expect.stringMatching(/not an ancestor/) });
  });
});
