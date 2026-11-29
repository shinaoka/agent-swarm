import { GithubApi } from "../github.js";

const MEMBER = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * `github-patrol --repos a/b,c/d`: the open PRs and issues of the repositories, as stable text.
 * No times, no durations; sorted. Contributions from outside the organisation say `external`.
 */
export async function githubPatrol(args: string[], gh: GithubApi): Promise<string> {
  const i = args.indexOf("--repos");
  const repos = (i >= 0 ? args[i + 1] ?? "" : "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!repos.length) throw new Error("github-patrol needs --repos owner/name[,owner/name]");
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    const { prs, issues } = await gh.listOpen(repo);
    for (const p of [...prs].sort((a, b) => a.number - b.number)) {
      lines.push(`PR ${repo}#${p.number} "${p.title}" by ${p.author} (${MEMBER.has(p.authorAssociation) ? "member" : "external"})${p.draft ? " draft" : ""} checks=${p.checks} review=${p.reviewDecision || "none"} labels=${p.labels.join(",") || "-"} comments=${p.comments}`);
    }
    for (const t of [...issues].sort((a, b) => a.number - b.number)) {
      lines.push(`ISSUE ${repo}#${t.number} "${t.title}" by ${t.author} (${MEMBER.has(t.authorAssociation) ? "member" : "external"}) labels=${t.labels.join(",") || "-"} comments=${t.comments}`);
    }
  }
  return lines.join("\n") + "\n";
}
