/**
 * Which program this process is. The dispatcher's powers (the Koushi owner surface, the SSH keys to `agentd`) are
 * built by classes that call `requireDispatcher()` first, so code running in the superagent, an advisor or a
 * test that never declared itself cannot construct them. This is a guard against a wrong wire-up, not a boundary
 * between two processes of one OS user: that boundary is the secret files and their directory modes.
 */
export type ProcessRole = "dispatcher" | "superagent";

let role: ProcessRole | undefined;

/** Declare the role of this process, once. Declaring the other role afterwards is an error. */
export function declareProcess(r: ProcessRole): void {
  if (role && role !== r) throw new Error(`this process is already the ${role}; it cannot also be the ${r}`);
  role = r;
}

export function requireDispatcher(what: string): void {
  if (role !== "dispatcher") throw new Error(`${what} is the dispatcher's alone (this process is ${role ? `the ${role}` : "not the dispatcher"})`);
}

/** Tests only. */
export function resetProcessRole(): void {
  role = undefined;
}
