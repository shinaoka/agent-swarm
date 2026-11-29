import { GithubApi } from "../github.js";

/** Member = a login in the configured list, or the repository owner when none is configured. Case-insensitive. */
export function isMember(login: string, members: string[], owner: string): boolean {
  const set = members.length ? members : [owner];
  return set.some((m) => m.toLowerCase() === login.toLowerCase());
}

/**
 * `github-patrol --repos a/b,c/d`: the open PRs and issues of the repositories, as stable text.
 * No times, no durations; sorted. Authors outside the configured member list say `external`.
 */
export async function githubPatrol(args: string[], gh: GithubApi, members: string[] = []): Promise<string> {
  const i = args.indexOf("--repos");
  const repos = (i >= 0 ? args[i + 1] ?? "" : "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!repos.length) throw new Error("github-patrol needs --repos owner/name[,owner/name]");
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    const { prs, issues } = await gh.listOpen(repo);
    const owner = members.length ? "" : await gh.repoOwner(repo); // once per repository, per patrol run
    const tag = (login: string) => (isMember(login, members, owner) ? "member" : "external");
    for (const p of [...prs].sort((a, b) => a.number - b.number)) {
      lines.push(`PR ${repo}#${p.number} "${p.title}" by ${p.author} (${tag(p.author)})${p.draft ? " draft" : ""} checks=${p.checks} review=${p.reviewDecision || "none"} labels=${p.labels.join(",") || "-"} comments=${p.comments}`);
    }
    for (const t of [...issues].sort((a, b) => a.number - b.number)) {
      lines.push(`ISSUE ${repo}#${t.number} "${t.title}" by ${t.author} (${tag(t.author)}) labels=${t.labels.join(",") || "-"} comments=${t.comments}`);
    }
  }
  return lines.join("\n") + "\n";
}
