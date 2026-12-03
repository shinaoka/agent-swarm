import { reposArg } from "./ref.js";

export interface ApiReader { apiJson?: (path: string) => Promise<unknown> }

/**
 * `required-contexts --repos a/b,c/d [--prs N]`: every required status context of the default branch that **no recent PR
 * head ever produced**. Such a context can never be satisfied, so every PR stays `blocked` with GitHub's "base branch
 * policy prohibits the merge" — indistinguishable from a policy refusal, and it cost one project about nine hours
 * (2026-12-02, two repositories). Both sources of a requirement are read (classic branch protection and repository
 * rulesets), and both ways a name is produced (check runs and legacy commit statuses).
 *
 * Prints one line per phantom context; nothing when every requirement is produced. Sorted, so a run repeats itself.
 */
export async function requiredContexts(args: string[], gh: ApiReader, o: { prs?: number } = {}): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("required-contexts needs --repos owner/name[,owner/name]");
  if (!gh.apiJson) throw new Error("required-contexts needs the gh CLI (no API reader)");
  const api = gh.apiJson;
  const i = args.indexOf("--prs");
  const n = Number(i >= 0 ? args[i + 1] : undefined) || o.prs || 5;
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    let branch = "main";
    try { branch = (await api(`repos/${repo}`) as any)?.default_branch ?? "main"; } catch { /* keep main */ }
    const required = new Map<string, string>();
    try {
      const p = await api(`repos/${repo}/branches/${branch}/protection/required_status_checks`) as any;
      for (const c of p?.contexts ?? []) required.set(String(c), "branch protection");
    } catch { /* no classic protection */ }
    try {
      const sets = await api(`repos/${repo}/rulesets`) as any[];
      for (const s of sets ?? []) {
        if (s?.target !== "branch") continue;
        const r = await api(`repos/${repo}/rulesets/${s.id}`) as any;
        for (const rule of r?.rules ?? []) {
          if (rule?.type !== "required_status_checks") continue;
          for (const c of rule.parameters?.required_status_checks ?? []) required.set(String(c.context), `ruleset "${r.name ?? s.id}"`);
        }
      }
    } catch { /* no rulesets */ }
    if (!required.size) continue;
    const produced = new Set<string>();
    let heads = 0;
    let pulls: any[] = [];
    try { pulls = (await api(`repos/${repo}/pulls?state=all&per_page=${n}&sort=created&direction=desc`) as any[]) ?? []; } catch { /* none readable */ }
    for (const p of pulls) {
      const sha = p?.head?.sha;
      if (!sha) continue;
      heads++;
      try { for (const r of (await api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`) as any)?.check_runs ?? []) produced.add(String(r.name)); } catch { /* none */ }
      try { for (const s of (await api(`repos/${repo}/commits/${sha}/status`) as any)?.statuses ?? []) produced.add(String(s.context)); } catch { /* none */ }
    }
    for (const [ctx, where] of required) {
      if (produced.has(ctx)) continue;
      lines.push(`${repo}: required context "${ctx}" (${where}) was produced by none of the ${heads} most recent PR heads`);
    }
  }
  return lines.length ? lines.join("\n") + "\n" : "";
}
