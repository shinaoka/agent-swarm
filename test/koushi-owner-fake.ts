import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

/**
 * A fake of Koushi's owner surface (`crates/koushi-mcp-host/src/owner_surface`), as faithful on the wire as it can be made
 * without the app: `owner.sock` in `owner_dir`, newline-delimited JSON, an owner hello that refuses unknown fields
 * (`{type:"hello", protocol:2, credential_id, proof:{kind:"secret", secret}}`) answered by `hello_ok` or a fatal
 * `{type:"error", code, reason}`, then `{type:"request", id, method, params}` frames answered by
 * `{type:"response", id, ok, result | error:{code, message, reason}}`. The method set is closed (anything else is
 * `unsupported / not_in_owner_surface`), parameters refuse unknown fields, and `profile/create` applies the checks of
 * plan §5 in the real order of mutate.rs: template, held slot, pool, agent account, live profile, senders vs the
 * template's ceiling, rooms vs the account's scope, joined-outside-scope.
 *
 * What it does NOT do: audit, rate limits, the 4-connection cap, the 60 s idle close, credential rotation, label
 * sanitising, the member-ceiling check, real sockets for profiles. Anything the client sends that the real surface would
 * not accept is recorded in `violations`, which a test asserts is empty.
 */
export interface FakePoolAccount {
  /** rooms the account is in scope for */
  scope: string[];
  /** rooms it is joined to; a room outside `scope` makes `profile/create` say joined_outside_scope */
  joined: string[];
  agent?: boolean;
}

interface Profile { id: string; slot: string; label: string; template: string; senders: string[]; rooms: string[]; spaces: string[]; wake: Record<string, string> }

const CODES = { policy: "not_permitted", invalid: "unsupported", conflict: "conflict", account: "account_unavailable" } as const;
class Refuse { constructor(readonly code: string, readonly reason: string, readonly message: string) {} }
const policy = (r: string, m: string) => new Refuse(CODES.policy, r, m);
const invalid = (r: string, m: string) => new Refuse(CODES.invalid, r, m);

const PARAMS: Record<string, { required: string[]; optional: string[] }> = {
  "status": { required: [], optional: [] },
  "profile/list": { required: [], optional: [] },
  "profile/create": { required: ["slot_account", "template", "label", "senders", "rooms"], optional: ["spaces"] },
  "profile/set_senders": { required: ["profile_id", "senders"], optional: [] },
  "profile/set_rooms": { required: ["profile_id", "rooms"], optional: ["spaces"] },
  "profile/set_wake": { required: ["profile_id", "room_id", "policy"], optional: [] },
  "profile/revoke": { required: ["profile_id"], optional: [] },
};

export class FakeOwnerSurface {
  readonly credentialId = "cred-test-1";
  readonly secret = "owner-secret-for-the-test";
  pool: Record<string, FakePoolAccount> = {};
  ceiling: Record<string, string[]> = { worker: [], advisor: [] };
  held = new Set<string>();
  profiles = new Map<string, Profile>();
  /** every request frame that reached the surface, in order */
  requests: Array<{ method: string; params: any }> = [];
  /** things the real surface would have refused at the protocol level, which the dispatcher must never do */
  violations: string[] = [];
  hellos = 0;
  private n = 0;
  private server?: net.Server;
  private conns = new Set<net.Socket>();

  constructor(readonly ownerDir: string) {}
  get socketPath() { return join(this.ownerDir, "owner.sock"); }
  methods(): string[] { return this.requests.map((r) => r.method); }

  async start(): Promise<void> {
    mkdirSync(this.ownerDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.ownerDir, "delegate.json"), JSON.stringify({ credential_id: this.credentialId }));
    writeFileSync(join(this.ownerDir, "delegate.secret"), this.secret + "\n", { mode: 0o600 });
    this.server = net.createServer((s) => this.connection(s));
    await new Promise<void>((res, rej) => { this.server!.once("error", rej); this.server!.listen(this.socketPath, () => res()); });
  }
  async stop(): Promise<void> {
    for (const c of this.conns) c.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    rmSync(this.socketPath, { force: true });
  }

  private connection(sock: net.Socket): void {
    this.conns.add(sock);
    sock.on("close", () => this.conns.delete(sock));
    sock.on("error", () => sock.destroy());
    let buf = "";
    let authed = false;
    const send = (m: unknown) => sock.write(JSON.stringify(m) + "\n");
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!authed) { authed = this.hello(line, send, sock); continue; }
        send(this.respond(line));
      }
    });
  }

  private hello(line: string, send: (m: unknown) => void, sock: net.Socket): boolean {
    this.hellos++;
    const fatal = (code: string, reason: string, message: string, violation?: string) => {
      if (violation) this.violations.push(violation);
      send({ type: "error", code, reason, message });
      sock.end();
      return false;
    };
    let h: any;
    try { h = JSON.parse(line); } catch { return fatal("unsupported", "not_owner_hello", "not JSON", "hello is not JSON"); }
    const keys = Object.keys(h ?? {}).sort().join(",");
    if (keys !== "credential_id,proof,protocol,type" || Object.keys(h.proof ?? {}).sort().join(",") !== "kind,secret") {
      return fatal("unsupported", "not_owner_hello", "not an owner hello", `hello fields are ${keys}`);
    }
    // One answer for every way of failing the credential, as the real surface gives.
    if (h.type !== "hello" || h.proof.kind !== "secret" || h.credential_id !== this.credentialId || h.proof.secret !== this.secret) {
      return fatal("unauthorized", "bad_credential", "the owner credential was refused");
    }
    if (h.protocol !== 2) return fatal("unsupported", "protocol_version", "unsupported protocol", `protocol ${h.protocol}`);
    send({ type: "hello_ok", protocol: 2, connection_id: "owner-fake", app_version: "0.0.0-fake" });
    return true;
  }

  private respond(line: string): unknown {
    let f: any;
    try { f = JSON.parse(line); } catch { this.violations.push("request is not JSON"); return this.fail(0, new Refuse("unsupported", "unparseable_frame", "not JSON")); }
    const ok = f && typeof f === "object" && f.type === "request" && Number.isInteger(f.id) && typeof f.method === "string" && Object.keys(f).every((k) => ["type", "id", "method", "params"].includes(k));
    if (!ok) { this.violations.push(`bad request frame: ${line.slice(0, 80)}`); return this.fail(Number(f?.id) || 0, new Refuse("unsupported", "unparseable_frame", "not a request frame")); }
    this.requests.push({ method: f.method, params: f.params });
    try { return { type: "response", id: f.id, ok: true, result: this.run(f.method, f.params ?? {}) }; }
    catch (e) { if (e instanceof Refuse) return this.fail(f.id, e); throw e; }
  }

  private fail(id: number, e: Refuse) {
    return { type: "response", id, ok: false, error: { code: e.code, message: e.message, reason: e.reason } };
  }

  private run(method: string, p: any): unknown {
    const spec = PARAMS[method];
    if (!spec) throw new Refuse("unsupported", "not_in_owner_surface", "the request is outside the owner surface");
    if (typeof p !== "object" || p === null || Array.isArray(p)) throw invalid("invalid_params", "params must be an object");
    for (const k of Object.keys(p)) if (![...spec.required, ...spec.optional].includes(k)) throw invalid("unknown_field", `unknown field ${k}`);
    for (const k of spec.required) if (p[k] === undefined) throw invalid("invalid_params", `missing ${k}`);
    const strs = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
    for (const k of ["slot_account", "template", "label", "profile_id", "room_id", "policy"]) if (p[k] !== undefined && typeof p[k] !== "string") throw invalid("invalid_params", `${k} must be a string`);
    for (const k of ["senders", "rooms", "spaces"]) if (p[k] !== undefined && !strs(p[k])) throw invalid("invalid_params", `${k} must be a list of strings`);
    switch (method) {
      case "status": return { role: "owner_delegate", app_version: "0.0.0-fake", template_names: Object.keys(this.ceiling), scope_rooms: [...new Set(Object.values(this.pool).flatMap((a) => a.scope))] };
      case "profile/list": return { profiles: [...this.profiles.values()].map((x) => ({ profile_id: x.id, label: x.label, template: x.template, account_id: x.slot, senders: x.senders, rooms: x.rooms })), held_slots: [...this.held] };
      case "profile/create": return this.create(p);
      case "profile/set_senders": {
        const x = this.profile(p.profile_id);
        this.checkSenders(x.template, p.senders);
        x.senders = p.senders;
        return { profile_id: x.id };
      }
      case "profile/set_rooms": {
        const x = this.profile(p.profile_id);
        const spaces = p.spaces ?? [];
        this.checkRooms(this.pool[x.slot], p.rooms, spaces);
        x.rooms = p.rooms; x.spaces = spaces;
        return { profile_id: x.id };
      }
      case "profile/set_wake": {
        const x = this.profile(p.profile_id);
        if (p.policy !== "none" && p.policy !== "mentions") throw policy("policy_not_allowed", "all is owner-only");
        if (!this.pool[x.slot].joined.includes(p.room_id) || !x.rooms.includes(p.room_id)) throw invalid("room_not_joined", "room is not joined or not in the profile");
        x.wake[p.room_id] = p.policy;
        return { profile_id: x.id };
      }
      case "profile/revoke": {
        // idempotent, and does not hold the slot
        return { revoked: this.profiles.delete(p.profile_id) };
      }
    }
    throw new Error("unreachable");
  }

  private profile(id: string): Profile {
    const x = this.profiles.get(id);
    if (!x) throw invalid("unknown_profile", "no such profile");
    return x;
  }

  private checkSenders(template: string, senders: string[]): void {
    if (!senders.length) throw invalid("empty_list", "senders must not be empty");
    if (!senders.every((s) => this.ceiling[template]?.includes(s))) throw policy("sender_outside_ceiling", "a sender is outside the template's ceiling");
  }

  private checkRooms(acct: FakePoolAccount, rooms: string[], spaces: string[]): void {
    if (!rooms.length && !spaces.length) throw invalid("empty_list", "rooms and spaces must not both be empty");
    for (const r of [...rooms, ...spaces]) {
      if (!acct.scope.includes(r)) throw policy("room_not_in_scope", "a room is not in the account's scope");
      if (!acct.joined.includes(r)) throw policy("room_not_joined", "the account is not joined to the room");
    }
  }

  private create(p: any): unknown {
    if (!(p.template in this.ceiling)) throw invalid("unknown_template", "no such template");
    if (this.held.has(p.slot_account)) throw policy("slot_held", "the owner revoked this slot; it stays held until the owner releases it");
    if (!p.label.trim()) throw invalid("invalid_label", "the label is empty");
    const acct = this.pool[p.slot_account];
    if (!acct) throw policy("account_outside_pool", "the slot account is not in the owner's pool");
    if (acct.agent === false) throw policy("not_agent_account", "not an agent account");
    const live = [...this.profiles.values()].find((x) => x.slot === p.slot_account);
    if (live) {
      const same = live.label === p.label && live.template === p.template && JSON.stringify(live.senders) === JSON.stringify(p.senders) && JSON.stringify(live.rooms) === JSON.stringify(p.rooms);
      if (same) return { profile_id: live.id, socket_path: `${this.ownerDir}/${live.id}.sock`, account_id: p.slot_account };
      throw live.label === p.label ? new Refuse(CODES.conflict, "conflict", "exists with different parameters") : policy("slot_in_use", "the slot already has a live profile");
    }
    this.checkSenders(p.template, p.senders);
    this.checkRooms(acct, p.rooms, p.spaces ?? []);
    if (acct.joined.some((r) => !acct.scope.includes(r))) throw policy("joined_outside_scope", "the account is joined to a room outside its scope");
    const id = `prof_${++this.n}`;
    this.profiles.set(id, { id, slot: p.slot_account, label: p.label, template: p.template, senders: p.senders, rooms: p.rooms, spaces: p.spaces ?? [], wake: {} });
    return { profile_id: id, socket_path: `${this.ownerDir}/${id}.sock`, account_id: p.slot_account };
  }
}
