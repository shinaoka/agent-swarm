import { GithubMerger } from "./github.js";
import { MergePort } from "./tools/context.js";

/**
 * `pr_merge`. The framework owns one rule here: the repository is one of the lead's own (upstream is a framework
 * boundary). Everything else is the repository's: it merges with the repository's own method, and branch protection,
 * required reviews and checks are enforced by GitHub, whose refusal reaches the caller as it is.
 */
export class OwnRepoMerger implements MergePort {
  constructor(private d: { repos: string[]; gh: GithubMerger }) {}

  async merge(a: { repo: string; pr: number }): Promise<string> {
    if (!this.d.repos.includes(a.repo)) throw new Error(`refused: ${a.repo} is not one of your own repositories; only those can be merged`);
    const method = await this.d.gh.defaultMergeMethod(a.repo);
    const r = await this.d.gh.mergePr(a.repo, a.pr, method);
    if (r && (r as any).method) return `merged ${a.repo}#${a.pr} by ${(r as any).method} (the repository's default method, ${method}, was refused)`;
    if (r && (r as any).queued) return `queued ${a.repo}#${a.pr} for auto-merge (${method}): the branch policy refuses the merge now, and GitHub merges it when the last requirement is met. The refusal said: ${(r as any).why.split("\n")[0]}`;
    return `merged ${a.repo}#${a.pr} by ${method}`;
  }
}
