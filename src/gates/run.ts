import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GithubApi, GithubReader } from "../github.js";
import { Memory } from "../memory.js";
import { Clock, systemClock, withTimeout } from "../util.js";
import { forkHeld } from "./approvals.js";
import { requiredContexts } from "./contexts.js";
import { githubPatrol } from "./patrol.js";
import { leadOfFromConfig, stallPatrol } from "./stall-patrol.js";
import { githubPrs } from "./prs.js";
import { runProcess } from "./process.js";
import { GateRef, parseGateRef } from "./ref.js";

export interface GateResult { code: number; out: string }
/** `stdin`: what a `prepare` script reads (a gate has none: its stdin is closed). */
export type GateRunner = (gate: string, opts?: { stdin?: string }) => Promise<GateResult>;

export const sha256 = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");

export interface GateRunnerOptions {
  members?: string[];
  /** #189: logins whose verdict comments count for the merged-without-verdict patrol, per repository. */
  verdictAuthors?: (repo: string) => string[] | undefined;
  /** #188: whether pr_merge recorded this merged PR (merge-audit.jsonl, read by the daemon). */
  mergeAudit?: (repo: string, pr: number) => boolean;
  /** #297: the PRs whose step carries an owner hold (`repo#N` → the hold's text). */
  heldPrs?: () => Map<string, string>;
  /** #320: the open steps carrying each issue and whether they still hold it (the untouched-ai-ready check reads it). */
  issueSteps?: () => Map<string, Array<{ id: string; state: string; held: boolean; line: string }>>;
  /** The agent's memory: where `script:<name>` scripts are. */
  memory?: Memory;
  clock?: Clock;
  /** Where scripts run: each run gets a fresh empty directory under here, removed after. */
  scratchRoot?: string;
  /** Read at each run, so a changed configuration applies. Defaults: 60 s, 1 MiB. */
  limits?: () => { timeoutMs: number; maxBytes: number };
  /** One line per script run. */
  log?: (line: string) => void;
}

/** What a script runs with: no secrets of the program (tokens, keys), only what a command needs to be found and to print. */
const scriptEnv = (home: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: home, LANG: "C.UTF-8", TMPDIR: home });

/**
 * Run a gate or a `prepare` step: a framework gate by name, a file of the configuration's `gates/`, a script of the
 * agent's memory, or a file of a repository at a commit. A script is read, checked against its pinned hash (a changed
 * one is refused), copied into a fresh scratch directory and run there with stdin closed, a timeout and an output cap.
 * A gate that cannot run, runs too long or prints too much is a failure (`code` not 0), never output.
 */
export function makeGateRunner(configDir: string, gh: GithubApi & Partial<Pick<GithubReader, "repoFile">>, o: GateRunnerOptions = {}): GateRunner {
  const clock = o.clock ?? systemClock;
  const limits = o.limits ?? (() => ({ timeoutMs: 60_000, maxBytes: 1024 * 1024 }));
  const root = o.scratchRoot ?? join(tmpdir(), "agent-swarm-gates");

  const read = async (ref: Exclude<GateRef, { kind: "framework" }>): Promise<Buffer | string> => {
    if (ref.kind === "config") {
      const f = join(configDir, "gates", ref.name);
      if (!existsSync(f)) return `unknown gate: ${ref.name}`;
      return readFileSync(f);
    }
    if (ref.kind === "memory") {
      if (!o.memory) return `no memory to read script ${ref.name} from`;
      const f = o.memory.path(`scripts/${ref.name}`);
      if (!existsSync(f)) return `no script ${ref.name} in memory`;
      return readFileSync(f);
    }
    if (!gh.repoFile) return `cannot read ${ref.repo}: no repository reader`;
    return Buffer.from(await gh.repoFile(ref.repo, ref.path, ref.commit), "utf8");
  };

  return async (gate, opts = {}) => {
    const t0 = Date.now();
    const say = (line: string) => { try { o.log?.(`${clock().toISOString()} ${line}`); } catch { /* logging must not fail a gate */ } };
    const { timeoutMs, maxBytes } = limits();
    try {
      const ref = parseGateRef(gate);
      if (ref.kind === "framework") {
        const run = ref.name === "stall-patrol" ? stallPatrol(ref.args, gh, {
          now: clock(),
          leadOf: leadOfFromConfig(configDir),
          readSeen: () => { try { return JSON.parse(readFileSync(o.memory!.path("gates/stall-patrol.json"), "utf8")) as Record<string, string>; } catch { return {}; } },
          writeSeen: (next) => { try { const p = o.memory!.path("gates/stall-patrol.json"); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(next, null, 2) + "\n"); } catch { /* the next patrol reports again */ } },
          ...(o.verdictAuthors ? { verdictAuthors: o.verdictAuthors } : {}),
          ...(o.heldPrs ? { held: o.heldPrs } : {}),
          ...(o.mergeAudit ? { mergeAudit: o.mergeAudit } : {}),
          ...(o.issueSteps ? { issueSteps: o.issueSteps } : {}),
        })
          : ref.name === "github-patrol" ? githubPatrol(ref.args, gh, o.members ?? [])
          : ref.name === "github-prs" ? githubPrs(ref.args, gh, clock)
          : ref.name === "fork-held" ? forkHeld(ref.args, gh)
          : requiredContexts(ref.args, gh);
        const out = await withTimeout(run, timeoutMs, `gate ${ref.name}`);
        if (Buffer.byteLength(out) > maxBytes) return { code: 125, out: `output over ${maxBytes} bytes` };
        return { code: 0, out };
      }
      const label = ref.kind === "repo" ? `repo:${ref.repo}@${ref.commit.slice(0, 12)}:${ref.path}` : ref.kind === "memory" ? `script:${ref.name}` : ref.name;
      const text = await read(ref);
      if (typeof text === "string") { say(`${label}: ${text}`); return { code: 127, out: text }; }
      const actual = sha256(text);
      if (ref.hash && ref.hash !== actual) {
        const why = `refused: ${label} has changed (sha256 ${actual}, the job names ${ref.hash}); a changed script is a new script: update the job to run it`;
        say(`${label}: ${why}`);
        return { code: 126, out: why };
      }
      mkdirSync(root, { recursive: true });
      const dir = mkdtempSync(join(root, "run-"));
      try {
        const file = join(dir, "script");
        writeFileSync(file, text, { mode: 0o700 });
        const cwd = join(dir, "cwd");
        mkdirSync(cwd);
        const r = await runProcess(file, ref.args, { cwd, stdin: opts.stdin, timeoutMs, maxBytes, env: scriptEnv(cwd) });
        say(`${label} sha256=${actual.slice(0, 12)} args=${JSON.stringify(ref.args)} exit=${r.code}${r.reason ? ` (${r.reason})` : ""} ${Date.now() - t0}ms out=${Buffer.byteLength(r.out)}B`);
        return r.code === 0 ? { code: 0, out: r.out } : { code: r.code, out: r.err.slice(0, 2000) };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } catch (e: any) {
      say(`${gate}: ${String(e.message ?? e).slice(0, 300)}`);
      return { code: 1, out: String(e.message ?? e).slice(0, 2000) };
    }
  };
}

/** The exit code of a `done_when: gate` script. */
export const gateExitCode = (run: GateRunner) => async (script: string) => (await run(script)).code;
