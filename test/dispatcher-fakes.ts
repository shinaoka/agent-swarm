import { readFileSync } from "node:fs";
import { AgentdEntry, AgentdPort, PrepareArgs, PrepareReport } from "../src/dispatcher/agentd.js";
import { CreateProfile, OwnerPort, OwnerSurfaceError } from "../src/dispatcher/koushi-owner.js";

/** Koushi's owner surface, in memory: the rules that matter here (a held slot, one profile per slot). */
export class FakeOwner implements OwnerPort {
  profiles = new Map<string, CreateProfile>();
  held = new Set<string>();
  creates: CreateProfile[] = [];
  revokes: string[] = [];
  failCreate?: Error;
  failRevoke?: Error;
  /** The token the owner port hands out for the slot (the appservice does; Koushi does not). */
  token?: string;
  private n = 0;
  async status() { return { role: "owner_surface", pool: [] }; }
  async profileList() { return { profiles: [...this.profiles.keys()].map((id) => ({ profile_id: id, label: this.profiles.get(id)!.label })), held_slots: [...this.held] }; }
  async create(p: CreateProfile) {
    this.creates.push(p);
    if (this.failCreate) throw this.failCreate;
    if (this.held.has(p.slotAccount)) throw new OwnerSurfaceError("profile/create", "conflict", "slot_held");
    if ([...this.profiles.values()].some((q) => q.slotAccount === p.slotAccount)) throw new OwnerSurfaceError("profile/create", "conflict", "slot_in_use");
    const id = `prof_${++this.n}`;
    this.profiles.set(id, p);
    return { profileId: id, ...(this.token ? { accessToken: this.token } : {}) };
  }
  async setSenders() {}
  async setRooms() {}
  async setWake() {}
  async revoke(id: string) {
    this.revokes.push(id);
    if (this.failRevoke) throw this.failRevoke;
    return this.profiles.delete(id);
  }
}

export class FakeAgentd implements AgentdPort {
  running = new Map<string, { machine: string; kind: string; cwd?: string }>();
  starts: any[] = [];
  killed: string[] = [];
  sent: Array<[string, string]> = [];
  fail?: Error;
  listFails = false;
  async spawn(machine: string, a: { kind: string; name: string; cwd?: string }) {
    if (this.fail) throw this.fail;
    this.starts.push({ machine, ...a });
    this.running.set(a.name, { machine, kind: a.kind, cwd: a.cwd });
  }
  /** The runner config file as it was when prepare was called. */
  runnerConfigs: string[] = [];
  prepares: Array<{ machine: string } & PrepareArgs> = [];
  prepareFails?: Error;
  /** What the next prepare reports as archived. */
  archive?: NonNullable<PrepareReport["archived"]>;
  async prepare(machine: string, a: PrepareArgs): Promise<PrepareReport> {
    if (this.prepareFails) throw this.prepareFails;
    this.prepares.push({ machine, ...a });
    if (a.runner !== undefined) this.runnerConfigs.push(a.runner);
    return { slot: a.slot, dir: `/w/${a.slot}`, job: a.job ?? "unknown", ...(this.archive ? { archived: this.archive } : {}), clones: a.repos.map((repo) => ({ repo, sha: "a".repeat(40) })), factsDir: a.facts ? `/w/${a.slot}/.agent/facts` : null, env: { CARGO_TARGET_DIR: `/w/.cache/${a.slot}/target` } };
  }
  /** States to report for a name, when a test needs one that is not `running` (a `hung` worker, an `exited` one). */
  states = new Map<string, string>();
  async list(machine: string): Promise<AgentdEntry[]> {
    if (this.listFails) throw new Error("ssh: timeout");
    return [...this.running].filter(([, v]) => v.machine === machine).map(([name, v]) => ({ name, kind: v.kind, state: this.states.get(name) ?? "running" }));
  }
  /** Session logs to return from tail, by worker name (the real one says "turn start" / "turn end"). */
  tails = new Map<string, string>();
  async tail(_m: string, name: string) {
    // the real agentd refuses a name it does not know; the dispatcher's fallback for a pruned record depends on it
    if (!this.running.has(name) && !this.states.has(name)) throw new Error(`agentd: no such worker ${name}`);
    return this.tails.get(name) ?? `screen of ${name}`;
  }
  async send(_m: string, name: string, text: string) { this.sent.push([name, text]); }
  async kill(_m: string, name: string) { this.killed.push(name); this.running.delete(name); }
}

