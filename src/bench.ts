import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { BenchJob, BenchProbe } from "./ledger/waits.js";

const run = promisify(execFile);

/**
 * #279: read the measurement host's queue in one short connection: `squeue` for the jobs in the queue (id, state, reason,
 * cpus, name) and `nproc` for the cores. The accounting log is not read (sacct is disabled on evo2): a job that is no
 * longer in the queue has left it, and the snapshot records when it was last seen. Read-only; a login must not disturb a
 * full-core job (the caller skips the connection while one runs).
 */
export function parseBenchProbe(out: string, now: Date): BenchProbe {
  const [queue, coresPart] = out.split(/---\r?\n?/);
  const jobs: Record<string, BenchJob> = {};
  for (const line of (queue ?? "").split(/\r?\n/)) {
    const [id, state, reason, cpus, name] = line.split("|");
    if (!id || !/^\d+/.test(id.trim())) continue;
    const st = String(state ?? "").trim();
    const running = /^(RUNNING|CONFIGURING|COMPLETING|SUSPENDED)$/i.test(st);
    const r = String(reason ?? "").trim();
    const c = String(cpus ?? "").trim();
    const n = String(name ?? "").trim();
    jobs[id.trim()] = {
      state: running ? "running" : "pending",
      ...(r && !/^(none|\(null\))$/i.test(r) ? { reason: r } : {}),
      ...(c && Number.isFinite(Number(c)) ? { cpus: Number(c) } : {}),
      ...(n && !/^(none|\(null\))$/i.test(n) ? { name: n } : {}),
      seenAt: now.toISOString(),
    };
  }
  const cores = Number(String(coresPart ?? "").trim());
  return { ok: true, jobs, ...(Number.isFinite(cores) && cores > 0 ? { cores } : {}) };
}

// `nproc --all`: the login's own nproc is the cgroup/affinity limit (2 on evo2), not the host's cores (16). The full-core
// check needs the host's cores, or every small job would look like a full-core one and stop the readings.
export const BENCH_PROBE_COMMAND = "squeue -h -o '%i|%T|%r|%C|%j' 2>/dev/null; echo ---; nproc --all";

/** Run the probe on `host` through ssh (a test injects the runner). */
export async function probeBenchHost(host: string, now: Date, ssh: (host: string, cmd: string) => Promise<string> = defaultSsh): Promise<BenchProbe> {
  try {
    return parseBenchProbe(await ssh(host, BENCH_PROBE_COMMAND), now);
  } catch (e) {
    return { ok: false, error: String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 200) };
  }
}

async function defaultSsh(host: string, cmd: string): Promise<string> {
  const { stdout } = await run("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, cmd], { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  return stdout;
}
