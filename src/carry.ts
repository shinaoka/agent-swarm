import type { CompareResult } from "./github.js";
import type { VerdictCarry, CarryRule } from "./verdicts.js";

/**
 * Can a verdict be carried from the reviewed head to a new head (#172)? The owner's rule (ops rules/10-work.md,
 * 2026-12-16): a small new head is checked by its diff by the lead itself, not re-reviewed whole. The program checks the
 * part it can see in the commits, so a carried verdict cannot stand for a change the rules do not cover:
 *
 *   1. merge-of-main  the new head is a merge whose first parent is the reviewed head, the second parent is on the base
 *                     branch, and the merge adds exactly that branch's changes — no file the PR also changed (a conflict
 *                     would have to be resolved by hand, which rule 1 does not cover).
 *   2. docs-only      every changed file is `*.md`, under `docs/`, or a CHANGELOG.
 *   3. diff-checked   a diff the lead checked: no new file, at most 30 changed lines, and the verdict names who checked it.
 *
 * A carried verdict is only valid when an earlier APPROVE verdict exists at the head it carries from; CI at the new head
 * is still required by the merge gate, this module only judges the diff.
 */
export interface CarryGh {
  compare?(repo: string, base: string, head: string): Promise<CompareResult>;
  commitParents?(repo: string, ref: string): Promise<{ sha: string; parents: string[] }>;
}

export interface CarryResult {
  ok: boolean;
  rule: CarryRule;
  why?: string;
  evidence?: string;
}

const same = (a: string, b: string) => a === b || (a.length >= 7 && b.startsWith(a)) || (b.length >= 7 && a.startsWith(b));
const CHANGE_CAP = 30;
/** A file a docs-only carry may touch. `comments-only` is not checkable from the diff and stays a full review. */
export const docsOnly = (file: string): boolean => /\.md$/i.test(file) || file.startsWith("docs/") || /(^|\/)changelog/i.test(file);

export async function verifyCarry(o: {
  gh: CarryGh;
  repo: string;
  /** The PR's base branch (the second parent of a main merge must be on it). */
  base?: string;
  newHead: string;
  carry: VerdictCarry;
  /** True when an APPROVE verdict exists at the carried-from head. */
  oldApprove: boolean;
}): Promise<CarryResult> {
  const { carry, newHead } = o;
  const fail = (why: string): CarryResult => ({ ok: false, rule: carry.rule, why });
  if (!o.oldApprove) return fail(`no APPROVE verdict exists at the carried-from head ${carry.from.slice(0, 8)}: nothing to carry`);
  if (!o.gh.compare || !o.gh.commitParents) return fail("this program cannot read the commits and changed files from GitHub (the compare and commit-parent readers are not available to this caller): ask for a full review at the new head, or merge only after a verdict at it — a lead cannot post a verdict itself");
  try {
    const old = await o.gh.commitParents(o.repo, carry.from);
    if (!old.sha) return fail(`the carried-from head ${carry.from} could not be read`);
    if (same(old.sha, newHead)) return fail("the carried-from head is the current head: this is not a carry");
    const diff = await o.gh.compare(o.repo, old.sha, newHead);
    if (diff.status !== "ahead" && diff.status !== "identical") return fail(`the reviewed head ${old.sha.slice(0, 8)} is not an ancestor of the new head (${diff.status || "unknown"}): the new head is not built on what was reviewed`);
    const files = diff.files;

    if (carry.rule === "merge-of-main") {
      if (!o.base) return fail("the PR's base branch is unknown, so a merge of it cannot be checked");
      const nw = await o.gh.commitParents(o.repo, newHead);
      if (nw.parents.length !== 2) return fail(`the new head is not a merge commit (it has ${nw.parents.length} parent(s)): rule merge-of-main is a merge of the base branch into the reviewed head`);
      if (!same(nw.parents[0], old.sha)) return fail(`the merge's first parent is ${nw.parents[0].slice(0, 8)}, not the reviewed head ${old.sha.slice(0, 8)}`);
      const main = nw.parents[1];
      const onBase = await o.gh.compare(o.repo, main, o.base);
      if (onBase.status !== "ahead" && onBase.status !== "identical") return fail(`the merge's second parent ${main.slice(0, 8)} is not on ${o.base} (compare with ${o.base}: ${onBase.status || "unknown"})`);
      const base = (await o.gh.compare(o.repo, main, old.sha)).mergeBase;
      if (!base) return fail("the merge base of the two parents could not be read");
      const prFiles = await o.gh.compare(o.repo, base, old.sha);
      const mainFiles = await o.gh.compare(o.repo, base, main);
      const prNames = new Set(prFiles.files.map((f) => f.filename));
      const overlap = mainFiles.files.map((f) => f.filename).filter((n) => prNames.has(n));
      if (overlap.length) {
        return fail(`the base branch changed file(s) the PR also changed (${overlap.slice(0, 3).join(", ")}): a conflict may have been resolved by hand, which rule merge-of-main does not cover — review the head`);
      }
      // The merge must add exactly the base branch's changes since the merge base: same files, same blobs, nothing else.
      const byName = new Map(files.map((f) => [f.filename, f]));
      if (files.length !== mainFiles.files.length) return fail(`the merge changes ${files.length} file(s) relative to the reviewed head, but ${o.base} changed ${mainFiles.files.length}: the merge is not a plain merge of ${o.base}`);
      for (const m of mainFiles.files) {
        const f = byName.get(m.filename);
        if (!f) return fail(`the merge does not carry ${o.base}'s change to ${m.filename}`);
        if (f.status !== m.status) return fail(`the merge shows ${m.filename} as ${f.status}, where ${o.base} has it ${m.status}`);
        if (m.status !== "removed" && m.sha && f.sha !== m.sha) return fail(`the merged ${m.filename} differs from ${o.base}'s version: the merge resolved something by hand`);
      }
      return { ok: true, rule: carry.rule, evidence: `a clean merge of ${o.base}: ${files.length} file(s), none the PR touched` };
    }

    if (carry.rule === "docs-only") {
      if (!files.length) return fail("the diff between the reviewed head and the new head is empty");
      const bad = files.filter((f) => !docsOnly(f.filename) || (f.previousFilename !== undefined && !docsOnly(f.previousFilename)));
      if (bad.length) return fail(`the diff is not docs-only: ${bad.slice(0, 3).map((f) => f.filename).join(", ")} is not a *.md, docs/ or CHANGELOG file`);
      return { ok: true, rule: carry.rule, evidence: `docs-only: ${files.length} file(s) (${files.slice(0, 3).map((f) => f.filename).join(", ")})` };
    }

    // diff-checked: the lead's own judgment, bounded so a large change cannot be carried.
    if (!carry.checkedBy) return fail("a diff-checked carry must name who checked the diff (the line Diff checked by: <name>)");
    if (!files.length) return fail("the diff between the reviewed head and the new head is empty");
    const added = files.filter((f) => f.status === "added");
    if (added.length) return fail(`the diff adds file(s) (${added.slice(0, 3).map((f) => f.filename).join(", ")}): a diff-checked carry adds no new file`);
    const changed = files.reduce((n, f) => n + f.additions + f.deletions, 0);
    if (changed > CHANGE_CAP) return fail(`the diff changes ${changed} lines: over the cap of ${CHANGE_CAP} for a diff-checked carry`);
    return { ok: true, rule: carry.rule, evidence: `${changed} changed line(s) in ${files.length} file(s), no new file, checked by ${carry.checkedBy}` };
  } catch (e) {
    return fail(`the commits could not be read: ${(e as Error).message}`);
  }
}
