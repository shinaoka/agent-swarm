import { readFileSync } from "node:fs";

/**
 * The pr_merge audit (#188): each lead appends one JSON line per `pr_merge` attempt to `merge-audit.jsonl` in the project
 * state directory; a merge that landed without such a line went around `pr_merge` (an owner's click also leaves none).
 * The reader keeps only the successful lines (`result: "merged"`).
 */
export function mergeAuditReader(path: string): (repo: string, pr: number) => boolean {
  let lastText: string | undefined;
  let merged = new Set<string>();
  return (repo: string, pr: number): boolean => {
    try {
      const text = readFileSync(path, "utf8");
      if (text !== lastText) {
        lastText = text;
        merged = new Set();
        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          try {
            const j = JSON.parse(line) as { route?: string; result?: string; repo?: string; pr?: number };
            if (j.route === "pr_merge" && j.result === "merged" && typeof j.repo === "string" && typeof j.pr === "number") merged.add(`${j.repo}#${j.pr}`);
          } catch { /* one bad line does not hide the others */ }
        }
      }
    } catch { /* no audit file yet: every merge then counts as unrecorded */ }
    return merged.has(`${repo}#${pr}`);
  };
}
