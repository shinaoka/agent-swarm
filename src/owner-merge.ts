/**
 * #319: repositories (and paths) whose PRs need the owner's approval message before `pr_merge` merges them:
 *
 *   [[owner_merge]]
 *   repo  = "example/ci"
 *   paths = [".github/workflows/labels.yml"]   # omitted = every PR of the repository
 *
 * The message must be a recorded owner message that names the PR (`<repo>#<number>` or `merge #<number>` in the lead's
 * own room), and a step for the PR records its event id (`task_update step=<id> owner_event=<id>`).
 */
export interface OwnerMergeRule {
  repo: string;
  paths?: string[];
  /** #322: PRs whose author is not in this list need the owner's message (`repo = "*"` for every repository of the project). */
  authorsExcept?: string[];
  /** require the message to be newer than the PR's present head commit (default: it may predate the head) */
  messageAfterHead?: boolean;
}

/** Every rule that names this repository (`owner/name`, or `*` for any repository of the project). */
export function ownerMergeRulesFor(rules: OwnerMergeRule[] | undefined, repo: string): OwnerMergeRule[] {
  const r = String(repo ?? "").toLowerCase();
  return (rules ?? []).filter((x) => x.repo === "*" || x.repo.toLowerCase() === r);
}

export function ownerMergeRuleFor(rules: OwnerMergeRule[] | undefined, repo: string): OwnerMergeRule | undefined {
  return ownerMergeRulesFor(rules, repo)[0];
}

/** #322: is the PR's author outside the rule's exceptions? A co-authored PR is decided by the PR's author. */
export function authorNeedsOwner(rule: OwnerMergeRule, author: string | undefined): boolean {
  if (!rule.authorsExcept) return false;
  const a = String(author ?? "").toLowerCase();
  return !rule.authorsExcept.some((x) => x.toLowerCase() === a);
}

/** #322: should this PR's step carry the program's hold ("needs the owner's number") for an author rule? */
export function authorHoldFor(rules: OwnerMergeRule[] | undefined, repo: string, author: string | undefined): string | undefined {
  const hit = ownerMergeRulesFor(rules, repo).find((r) => r.authorsExcept && authorNeedsOwner(r, author));
  if (!hit) return undefined;
  return `needs the owner's number: author ${author ?? "unknown"} is not in authors_except (${(hit.authorsExcept ?? []).join(", ")}) — [[owner_merge]] ${hit.repo}; the owner's message naming ${repo}#… (recorded with task_update owner_event) lifts it`;
}

/** The paths a unified diff changes (the b/ side of each `diff --git` line). */
export function changedPaths(diff: string): string[] {
  const out = new Set<string>();
  for (const line of String(diff ?? "").split("\n")) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) out.add(m[2]);
  }
  return [...out];
}

/** Does a path match a configured path or glob (`*`, `?`, `**`); a directory prefix matches everything under it. */
export function pathMatches(path: string, pattern: string): boolean {
  const p = String(pattern ?? "").replace(/^\.\//, "");
  if (!p) return false;
  if (!/[*?]/.test(p)) {
    const dir = p.replace(/\/+$/, "");
    return path === dir || path.startsWith(`${dir}/`);
  }
  const re = new RegExp("^" + p.split(/(\*\*|\*|\?)/).map((t) => (t === "**" ? ".*" : t === "*" ? "[^/]*" : t === "?" ? "[^/]" : t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("") + "$");
  return re.test(path);
}

/** Do the changed paths touch one of the rule's paths? No paths configured: every PR of the repository. */
export function prMatchesOwnerMerge(rule: OwnerMergeRule, paths: string[]): boolean {
  if (!rule.paths?.length) return true;
  return paths.some((f) => rule.paths!.some((g) => pathMatches(f, g)));
}

/** Does the owner's message name this PR: `<repo>#<number>` or `merge #<number>` (case-insensitive)? */
export function ownerMessageNamesPr(body: string, repo: string, number: number): boolean {
  const b = String(body ?? "");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(^|[^\\w./-])${esc(repo)}#${number}(?![0-9])`, "i").test(b)) return true;
  return new RegExp(`(^|[^\\w])merge\\s+(?:PR\\s*)?#${number}(?![0-9])`, "i").test(b);
}
