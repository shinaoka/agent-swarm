import { formatCloses, GithubApi } from "../github.js";
import { reposArg } from "./ref.js";

/**
 * Member = a login in the configured list, or the repository owner when none is configured. Case-insensitive.
 * Kept for the synchronous callers; the patrol itself asks `contributorClass`, because a configured list that is empty
 * used to make every human `external` (issue #64).
 */
export function isMember(login: string, members: string[], owner: string): boolean {
  const set = members.length ? members : [owner];
  return set.some((m) => m.toLowerCase() === login.toLowerCase());
}

/**
 * `github-patrol --repos a/b,c/d`: the open PRs and issues of the repositories, as stable text.
 * No times, no durations; sorted. An author's class comes from `contributorClass` (org membership first, then history), so
 * an org member is never printed as external; `external` is reserved for a login that is neither (issue #64).
 */
export async function githubPatrol(args: string[], gh: GithubApi, members: string[] = []): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("github-patrol needs --repos owner/name[,owner/name]");
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    const { prs, issues } = await gh.listOpen(repo);
    const owner = members.length ? "" : await gh.repoOwner(repo); // once per repository, per patrol run
    const classes = new Map<string, string>();
    const tag = async (login: string): Promise<string> => {
      const known = classes.get(login);
      if (known) return known;
      const c = gh.contributorClass ? (await gh.contributorClass(repo, login, members).catch(() => undefined))?.class : undefined;
      const label = c ? (c === "prior-contributor" ? "member" : c === "owner" ? "member" : c === "member" ? "member" : "external") : (isMember(login, members, owner) ? "member" : "external");
      classes.set(login, label);
      return label;
    };
    // A comment or label change can send the lead only the issue line in the next diff.
    const linked = new Map<string, string[]>();
    for (const p of [...prs].sort((a, b) => a.number - b.number)) {
      for (const ref of p.closes ?? []) {
        const key = ref.toLowerCase();
        if (!linked.has(key)) linked.set(key, []);
        linked.get(key)!.push(`${repo}#${p.number}`);
      }
      lines.push(`PR ${repo}#${p.number} "${p.title}" by ${p.author} (${await tag(p.author)})${p.draft ? " draft" : ""} checks=${p.checks} review=${p.reviewDecision || "none"} labels=${p.labels.join(",") || "-"} comments=${p.comments}${formatCloses(p)}`);
    }
    for (const t of [...issues].sort((a, b) => a.number - b.number)) {
      const links = linked.get(`${repo}#${t.number}`.toLowerCase());
      lines.push(`ISSUE ${repo}#${t.number} "${t.title}" by ${t.author} (${await tag(t.author)}) labels=${t.labels.join(",") || "-"} comments=${t.comments}${links ? ` linked_prs=${links.join(",")}` : ""}`);
    }
  }
  return lines.join("\n") + "\n";
}
