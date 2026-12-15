import { shellSplit } from "../util.js";

/** The gates the framework provides, by name. Their code is the program's own; nothing to pin. */
export const FRAMEWORK_GATES = ["github-patrol", "github-prs", "stall-patrol", "required-contexts", "fork-held"];

/** A script's name in an agent's memory or in the configuration's `gates/`: one path component. */
export const SCRIPT_NAME = /^[A-Za-z0-9][\w.-]*$/;
const HASH = /^[0-9a-f]{64}$/;
const REPO_REF = /^repo:([\w.-]+\/[\w.-]+)@([0-9a-f]{40}):(.+)$/;

/**
 * What a job's `gate` or `prepare` names, before its arguments:
 * - `github-patrol ...`: a framework gate;
 * - `my-gate.sh[#<sha256>]`: a file of the configuration's `gates/` (the hash is optional: the owner's own git tree pins it);
 * - `script:<name>#<sha256>`: a script of the agent's memory (`scripts/<name>`), always pinned by hash;
 * - `repo:<owner>/<repo>@<40-hex commit>:<path>[#<sha256>]`: a file of a repository at that commit (the commit pins it).
 */
export type GateRef =
  | { kind: "framework"; name: string; args: string[] }
  | { kind: "config"; name: string; args: string[]; hash?: string }
  | { kind: "memory"; name: string; args: string[]; hash: string }
  | { kind: "repo"; repo: string; commit: string; path: string; args: string[]; hash?: string };

export function parseGateRef(spec: string): GateRef {
  const [head, ...args] = shellSplit(spec);
  if (!head) throw new Error("empty gate");
  const [base, hash, extra] = head.split("#");
  if (extra !== undefined) throw new Error(`more than one # in ${head}`);
  if (hash !== undefined && !HASH.test(hash)) throw new Error(`the hash after # must be a sha256 in lowercase hex (64 characters): ${head}`);
  if (base.startsWith("repo:")) {
    const m = REPO_REF.exec(base);
    if (!m) throw new Error(`a repository script is repo:<owner>/<repo>@<40-hex commit>:<path>, not ${base}`);
    if (m[3].startsWith("/") || m[3].split("/").some((p) => p === ".." || p === "")) throw new Error(`not a path inside the repository: ${m[3]}`);
    return { kind: "repo", repo: m[1], commit: m[2], path: m[3], args, ...(hash ? { hash } : {}) };
  }
  if (base.startsWith("script:")) {
    const name = base.slice(7);
    if (!SCRIPT_NAME.test(name)) throw new Error(`not a script name: ${name}`);
    if (!hash) throw new Error(`a script of memory is pinned by its hash: script:${name}#<sha256>`);
    return { kind: "memory", name, args, hash };
  }
  if (!SCRIPT_NAME.test(base)) throw new Error(`not a gate name: ${base}`);
  if (FRAMEWORK_GATES.includes(base)) {
    if (hash) throw new Error(`${base} is a framework gate; it takes no hash`);
    return { kind: "framework", name: base, args };
  }
  return { kind: "config", name: base, args, ...(hash ? { hash } : {}) };
}

/** `--repos a,b` of a framework gate's arguments. */
export function reposArg(args: string[]): string[] {
  const i = args.indexOf("--repos");
  return (i >= 0 ? args[i + 1] ?? "" : "").split(",").map((s) => s.trim()).filter(Boolean);
}
