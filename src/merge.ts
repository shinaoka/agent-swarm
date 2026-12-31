import { GithubApi, GithubMerger, GithubReader } from "./github.js";
import { MergePort } from "./tools/context.js";
import { VERDICT_CHECK } from "./verdicts.js";

/**
 * `pr_merge`. The framework owns one rule here: the repository is one of the lead's own (upstream is a framework
 * boundary). Everything else is the repository's: it merges with the repository's own method, and branch protection,
 * required reviews and checks are enforced by GitHub, whose refusal reaches the caller as it is.
 */
export class OwnRepoMerger implements MergePort {
  /** `onMerged` records the merge (the lead's ledger does): a merge made elsewhere can then be told apart (#101). */
  constructor(private d: { repos: string[]; gh: GithubMerger & Partial<GithubApi & GithubReader>; onMerged?: (m: { repo: string; pr: number; head: string; mergeCommit?: string; method?: string }) => void }) {}

  /** #293: disarm an auto-merge a previous call armed (no agent could undo it before). */
  async disableAuto(repo: string, pr: number): Promise<boolean> {
    const gh = this.d.gh as any;
    if (typeof gh.disableAutoMerge !== "function") throw new Error("this program cannot disable auto-merge (no GraphQL writer)");
    return !!(await gh.disableAutoMerge(repo, pr));
  }

  async merge(a: { repo: string; pr: number; head?: string; method?: "squash" | "merge" | "rebase" }): Promise<string> {
    if (!this.d.repos.includes(a.repo)) throw new Error(`refused: ${a.repo} is not one of your own repositories; only those can be merged`);
    // #325: a chosen method (e.g. "merge" for a PR bringing main into an integration branch) is used as given and not
    // traded for another one when GitHub refuses it; the method that landed is what the merge record carries.
    const method = a.method ?? (await this.d.gh.defaultMergeMethod(a.repo));
    // Auto-merge outlives the head it was armed for (#293). It is safe only where the branch requires the verdict at the
    // head: a new head then has none and GitHub waits. Where that is not required, or cannot be read, nothing is armed.
    const policy = await (this.d.gh as any).protection?.(a.repo).catch(() => undefined);
    const auto = ((policy?.requiredChecks ?? []) as string[]).some((c) => VERDICT_CHECK.test(c));
    // #293: arming auto-merge for a PR GitHub cannot merge at all (a conflict) leaves a live entry that merges a *new* head
    // with no verdict, and nothing in the swarm could read or disarm it. Refuse first, before anything is armed.
    const now = await (this.d.gh as any).pr?.(a.repo, a.pr).catch(() => undefined);
    if (now?.mergeable === "CONFLICTING") {
      throw new Error(`refused: ${a.repo}#${a.pr} is CONFLICTING (it cannot be merged into its base). Nothing was armed: resolve the conflict (push a merge of the base, or rebase) and call pr_merge again. If an earlier call armed auto-merge, disarm it with pr_merge disable_auto=true.`);
    }
    let r;
    try {
      r = await this.d.gh.mergePr(a.repo, a.pr, method, { ...(a.head ? { head: a.head } : {}), auto, ...(a.method ? { noFallback: true } : {}) });
    } catch (e) {
      // "base branch policy prohibits the merge" names nothing. GitHub stays the authority, but a refusal an agent cannot
      // attribute costs a run and a round trip: say which required context is red, pending or absent at this head (#68).
      const why = (e as Error).message ?? "";
      if (!/base branch policy|not mergeable|prohibits the merge/i.test(why)) throw e;
      const detail = await this.explainBlock(a.repo, a.pr).catch(() => "");
      const next = "\n\nNothing was armed: when the requirement is met, call pr_merge again.";
      throw new Error((detail ? `${why}\n\nWhich requirement blocks (read from the branch's protection and the head's checks):\n${detail}` : why) + next);
    }
    if (r && (r as any).method) return `merged ${a.repo}#${a.pr} by ${(r as any).method} (the repository's default method, ${method}, was refused)`;
    if (r && (r as any).queued) return `queued ${a.repo}#${a.pr} for auto-merge (${(r as any).method ?? method}): the branch policy refuses the merge now, and GitHub merges it when the last requirement is met. The refusal said: ${(r as any).why.split("\n")[0]}`;
    try {
      const after = await (this.d.gh as any).pr?.(a.repo, a.pr).catch(() => undefined);
      this.d.onMerged?.({ repo: a.repo, pr: a.pr, head: after?.headSha ?? "", ...(after?.mergeCommit ? { mergeCommit: String(after.mergeCommit) } : {}), method: (r as any)?.method ?? method });
    } catch { /* the record is best effort: the merge happened either way */ }
    return `merged ${a.repo}#${a.pr} by ${method}`;
  }

  /** Every required context of the base branch, with its state at this head, and the review side of the policy (#68). */
  private async explainBlock(repo: string, pr: number): Promise<string> {
    const gh = this.d.gh as any;
    let p: any;
    try { p = await gh.protection?.(repo); } catch (e) { const x = e as any; return `- the branch protection could not be read: ${[String(x?.message ?? e), x?.stderr ? String(x.stderr) : ""].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 300)}`; }
    if (!p) return "- the branch protection could not be read (this program has no protection reader): the required contexts are unknown";
    const head = await gh.pr?.(repo, pr).then((x: any) => x.headSha).catch(() => undefined);
    const checks: Array<{ name: string; bucket: string }> = head ? (await gh.prChecks?.(repo, head).catch(() => [])) ?? [] : [];
    const statuses: Array<{ name: string; bucket: string }> = head ? (await gh.commitStatuses?.(repo, head).catch(() => [])) ?? [] : [];
    const runs = [...checks, ...statuses];
    const state = (name: string) => {
      const r = runs.find((x) => x.name === name);
      if (!r) return "absent (no run on this head)";
      if (r.bucket === "pass") return "success";
      if (r.bucket === "fail") return "FAILURE";
      if (r.bucket === "pending") return "pending";
      return r.bucket || "unknown";
    };
    const lines: string[] = [];
    const required: string[] = p.requiredChecks ?? [];
    if (p.error) lines.push(`- the branch protection could not be read completely (${p.error}): the list of required contexts below may be incomplete`);
    for (const c of required) lines.push(`- ${c}: ${state(c)}`);
    if (p.requiredApprovals > 0) lines.push(`- an approving review: required (${p.requiredApprovals})`);
    if (p.conversationResolution) lines.push("- every review conversation resolved: required");
    const unmet = required.filter((c: string) => state(c) !== "success");
    // Contexts that are not green at this head even when the protection read did not list them as required (#212: the
    // blocking context was a commit status the App could not read from the protection endpoint; naming only the required
    // list left the refusal unexplained).
    const notGreen = runs.filter((r) => r.bucket !== "pass" && !required.includes(r.name));
    if (notGreen.length) lines.push(`- contexts not green at this head (not listed as required by the protection read): ${notGreen.map((r) => `${r.name}: ${r.bucket === "fail" ? "FAILURE" : r.bucket === "pending" ? "pending" : r.bucket || "unknown"}`).join(", ")}`);
    if (!required.length) {
      lines.push("- the branch protection read returned no required contexts: the requirement that blocks may be a repository rule or policy this read does not show; check the contexts not green at this head above, or read the branch protection as the owner");
    } else if (!unmet.length && !notGreen.length) {
      lines.push(p.error
        ? "- the required contexts listed are green, but the protection read was incomplete: the blocking requirement may be one this read did not return"
        : "- every required context is green and no review requirement is unmet: the cause of GitHub's refusal is not among them, and it is not identified here");
    }
    return lines.join("\n");
  }
}
