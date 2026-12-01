import { GithubApi } from "../github.js";
import { Clock } from "../util.js";
import { reposArg } from "./ref.js";

const HOUR = 3_600_000;

/**
 * `github-prs --repos a/b,c/d --idle-hours N`: the open PRs that nobody touched for at least N hours, as stable text.
 * One line per PR, sorted by repository and number: number, title, author, draft, review decision, checks. The only
 * thing that moves with time is `idle`, a coarse bucket (a multiple of N hours), so a PR that stays idle prints the
 * same lines run after run and the output changes when it crosses into the next bucket.
 */
export async function githubPrs(args: string[], gh: Pick<GithubApi, "listOpen">, clock: Clock): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("github-prs needs --repos owner/name[,owner/name]");
  const i = args.indexOf("--idle-hours");
  const hours = Number(i >= 0 ? args[i + 1] : undefined);
  if (!Number.isInteger(hours) || hours < 1) throw new Error("github-prs needs --idle-hours N (a whole number of hours, at least 1)");
  const now = clock().getTime();
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    const { prs } = await gh.listOpen(repo);
    for (const p of [...prs].sort((a, b) => a.number - b.number)) {
      const idle = (now - Date.parse(p.updatedAt)) / HOUR;
      if (!(idle >= hours)) continue;
      lines.push(`PR ${repo}#${p.number} "${p.title}" by ${p.author}${p.draft ? " draft" : ""} review=${p.reviewDecision || "none"} checks=${p.checks} idle>=${Math.floor(idle / hours) * hours}h`);
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
