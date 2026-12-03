import { reposArg } from "./ref.js";

export interface ApiReader { apiJson?: (path: string) => Promise<unknown> }

/**
 * `fork-held --repos a/b,c/d`: the workflow runs a fork's first-time contributor started that wait for a
 * maintainer's approval (`action_required`). GitHub does not run them until someone approves, so a PR can sit for hours
 * with every check "pending" and nobody looking: that is what happened on 2026-12-03 (rsmpi-rt #9, one hour, unnoticed,
 * because the repository was not watched at all).
 *
 * One line per run, sorted; nothing when nothing waits. The approval itself is a write (`ci_approve`), not this gate.
 */
export async function forkHeld(args: string[], gh: ApiReader): Promise<string> {
  const repos = reposArg(args);
  if (!repos.length) throw new Error("fork-held needs --repos owner/name[,owner/name]");
  if (!gh.apiJson) throw new Error("fork-held needs the gh CLI (no API reader)");
  const api = gh.apiJson;
  const lines: string[] = [];
  for (const repo of [...repos].sort()) {
    let runs: any[] = [];
    try { runs = ((await api(`repos/${repo}/actions/runs?status=action_required&per_page=50`) as any)?.workflow_runs ?? []) as any[]; } catch { continue; }
    for (const r of runs) {
      const pr = (r.pull_requests ?? [])[0];
      lines.push(`${repo}#${pr?.number ?? "?"} run ${r.id} "${String(r.name ?? "")}" by ${r.head_repository?.owner?.login ?? "?"} waits for approval (started ${String(r.created_at ?? "").slice(0, 16).replace("T", " ")})`);
    }
  }
  return lines.length ? lines.sort().join("\n") + "\n" : "";
}
