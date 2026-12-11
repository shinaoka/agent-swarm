import { GithubApi, GithubMerger, GithubReader } from "./github.js";
import { MergePort } from "./tools/context.js";

/**
 * `pr_merge`. The framework owns one rule here: the repository is one of the lead's own (upstream is a framework
 * boundary). Everything else is the repository's: it merges with the repository's own method, and branch protection,
 * required reviews and checks are enforced by GitHub, whose refusal reaches the caller as it is.
 */
export class OwnRepoMerger implements MergePort {
  /** `onMerged` records the merge (the lead's ledger does): a merge made elsewhere can then be told apart (#101). */
  constructor(private d: { repos: string[]; gh: GithubMerger & Partial<GithubApi & GithubReader>; onMerged?: (m: { repo: string; pr: number; head: string; mergeCommit?: string; method?: string }) => void }) {}

  async merge(a: { repo: string; pr: number }): Promise<string> {
    if (!this.d.repos.includes(a.repo)) throw new Error(`refused: ${a.repo} is not one of your own repositories; only those can be merged`);
    const method = await this.d.gh.defaultMergeMethod(a.repo);
    let r;
    try {
      r = await this.d.gh.mergePr(a.repo, a.pr, method);
    } catch (e) {
      // "base branch policy prohibits the merge" names nothing. GitHub stays the authority, but a refusal an agent cannot
      // attribute costs a run and a round trip: say which required context is red, pending or absent at this head (#68).
      const why = (e as Error).message ?? "";
      if (!/base branch policy|not mergeable|prohibits the merge/i.test(why)) throw e;
      const detail = await this.explainBlock(a.repo, a.pr).catch(() => "");
      throw new Error(detail ? `${why}\n\nWhich requirement blocks (read from the branch's protection and the head's checks):\n${detail}` : why);
    }
    if (r && (r as any).method) return `merged ${a.repo}#${a.pr} by ${(r as any).method} (the repository's default method, ${method}, was refused)`;
    if (r && (r as any).queued) return `queued ${a.repo}#${a.pr} for auto-merge (${method}): the branch policy refuses the merge now, and GitHub merges it when the last requirement is met. The refusal said: ${(r as any).why.split("\n")[0]}`;
    try {
      const after = await (this.d.gh as any).pr?.(a.repo, a.pr).catch(() => undefined);
      this.d.onMerged?.({ repo: a.repo, pr: a.pr, head: after?.headSha ?? "", ...(after?.mergeCommit ? { mergeCommit: String(after.mergeCommit) } : {}), method });
    } catch { /* the record is best effort: the merge happened either way */ }
    return `merged ${a.repo}#${a.pr} by ${method}`;
  }

  /** Every required context of the base branch, with its state at this head, and the review side of the policy (#68). */
  private async explainBlock(repo: string, pr: number): Promise<string> {
    const gh = this.d.gh as any;
    const p = await gh.protection?.(repo);
    if (!p) return "";
    const head = await gh.pr?.(repo, pr).then((x: any) => x.headSha).catch(() => undefined);
    const runs: Array<{ name: string; bucket: string }> = head ? (await gh.prChecks?.(repo, head).catch(() => [])) ?? [] : [];
    const state = (name: string) => {
      const r = runs.find((x) => x.name === name);
      if (!r) return "absent (no run on this head)";
      if (r.bucket === "pass") return "success";
      if (r.bucket === "fail") return "FAILURE";
      if (r.bucket === "pending") return "pending";
      return r.bucket || "unknown";
    };
    const lines = p.requiredChecks.map((c: string) => `- ${c}: ${state(c)}`);
    if (p.requiredApprovals > 0) lines.push(`- an approving review: required (${p.requiredApprovals})`);
    if (p.conversationResolution) lines.push("- every review conversation resolved: required");
    const unmet = p.requiredChecks.filter((c: string) => state(c) !== "success");
    if (!unmet.length) lines.push("- every required context is green and no review requirement is unmet: the cause of GitHub's refusal is not among them, and it is not identified here");
    return lines.join("\n");
  }
}
