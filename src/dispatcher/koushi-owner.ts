import { readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { requireDispatcher } from "./process.js";

/**
 * The reasons Koushi's owner surface gives for a refusal (`crates/koushi-mcp-host/src/owner_surface`), with what
 * each means for the dispatcher. A reason this list does not know becomes `unknown` and keeps its text.
 */
export const OWNER_REASONS = {
  slot_held: "the owner holds this slot account after a revoke",
  slot_in_use: "the slot account already has a live profile",
  account_outside_pool: "the slot account is not in the owner's pool",
  not_agent_account: "the slot account is not an agent account (any more)",
  account_unavailable: "the slot account is signed out or locked",
  unknown_template: "the owner has no grant template of that name",
  sender_outside_ceiling: "a sender is outside the template's ceiling",
  joined_outside_scope: "the slot account is joined to a room outside its scope: the owner must leave or add it",
  room_not_in_scope: "a room is not in the slot account's scope",
  room_not_joined: "the slot account is in scope for a room but not joined to it",
  room_member_outside_ceiling: "a scope room has a member outside the ceiling",
  empty_list: "a list that must not be empty was empty",
  invalid_label: "the label was not accepted",
  conflict: "a profile with this slot and label exists with other parameters",
  unknown_profile: "no such profile of this surface",
  policy_not_allowed: "the wake policy is owner-only",
  surface_off: "the owner switched the owner surface off",
  credential_rotated: "the owner replaced the delegate credential",
  owner_credential: "the delegate credential was refused",
  rate_limited: "too many requests to the owner surface",
  connection_limit: "too many connections to the owner surface",
  socket_unavailable: "the profile socket could not be bound",
  settings_unavailable: "Koushi's settings could not be written",
  profile_store_unusable: "Koushi's profile store cannot be used",
  audit_unavailable: "Koushi could not write its audit, so changed nothing",
  not_in_owner_surface: "the request is outside the owner surface",
  unknown_field: "the request had a field the surface does not list",
  invalid_params: "the request's parameters were not valid",
} as const;
export type OwnerReason = keyof typeof OWNER_REASONS;
export const isOwnerReason = (r: unknown): r is OwnerReason => typeof r === "string" && Object.hasOwn(OWNER_REASONS, r);

/** The owner surface answered, and said no. `code` is the wire error code, `reason` the closed token. */
export class OwnerSurfaceError extends Error {
  readonly reason: OwnerReason | "unknown";
  constructor(readonly method: string, readonly code: string, rawReason: string | undefined, detail?: string) {
    const reason = isOwnerReason(rawReason) ? rawReason : "unknown";
    super(`koushi ${method}: ${rawReason ?? code}${reason !== "unknown" ? ` (${OWNER_REASONS[reason]})` : detail ? ` (${detail.slice(0, 200)})` : ""}`);
    this.reason = reason;
    this.rawReason = rawReason;
  }
  readonly rawReason?: string;
}

/** The owner surface could not be reached or did not answer: nothing is known about whether the request was applied. */
export class OwnerUnreachable extends Error {}

export interface CreateProfile {
  slotAccount: string;
  template: string;
  label: string;
  senders: string[];
  rooms: string[];
  spaces?: string[];
}

export interface OwnerPort {
  status(): Promise<any>;
  profileList(): Promise<{ profiles: Array<{ profile_id: string; label: string; [k: string]: unknown }>; held_slots: string[] }>;
  create(p: CreateProfile): Promise<{ profileId: string; socketPath?: string; accountId?: string; /** the slot's Matrix token, when the owner port hands one out (the appservice) */ accessToken?: string }>;
  setSenders(profileId: string, senders: string[]): Promise<void>;
  setRooms(profileId: string, rooms: string[], spaces?: string[]): Promise<void>;
  setWake(profileId: string, roomId: string, policy: "none" | "mentions"): Promise<void>;
  revoke(profileId: string): Promise<boolean>;
}

const PROTOCOL = 2;

/**
 * A client of Koushi's `owner.sock` (newline-delimited JSON): hello with the delegate credential, then requests.
 * It reads the credential id from `delegate.json` and the secret from `delegate.secret` in Koushi's owner
 * directory on every call, so a rotation needs no restart. One connection per call: the surface allows four and
 * closes an idle one after 60 s.
 *
 * Only the dispatcher process may build one (`requireDispatcher`): the superagent's process has no way to.
 */
export class OwnerClient implements OwnerPort {
  constructor(private o: { ownerDir: string; timeoutMs?: number }) {
    requireDispatcher("the Koushi owner client");
  }

  private credentials(): { id: string; secret: string } {
    try {
      const id = JSON.parse(readFileSync(join(this.o.ownerDir, "delegate.json"), "utf8")).credential_id;
      const secret = readFileSync(join(this.o.ownerDir, "delegate.secret"), "utf8").trim();
      if (typeof id !== "string" || !id || !secret) throw new Error("incomplete");
      return { id, secret };
    } catch {
      throw new OwnerUnreachable(`the delegate credential cannot be read from ${this.o.ownerDir} (delegate.json, delegate.secret): has the owner created the dispatcher access?`);
    }
  }

  private async call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const { id, secret } = this.credentials();
    const path = join(this.o.ownerDir, "owner.sock");
    const timeoutMs = this.o.timeoutMs ?? 15_000;
    return await new Promise((resolve, reject) => {
      const sock = net.createConnection(path);
      let buf = "";
      let stage: "hello" | "request" = "hello";
      const done = (f: () => void) => { clearTimeout(timer); sock.destroy(); f(); };
      const timer = setTimeout(() => done(() => reject(new OwnerUnreachable(`koushi ${method}: no answer in ${timeoutMs} ms`))), timeoutMs);
      sock.on("error", (e) => done(() => reject(new OwnerUnreachable(`koushi owner surface at ${path}: ${(e as Error).message}`))));
      sock.on("close", () => done(() => reject(new OwnerUnreachable(`koushi ${method}: the connection closed before an answer`))));
      sock.on("connect", () => sock.write(JSON.stringify({ type: "hello", protocol: PROTOCOL, credential_id: id, proof: { kind: "secret", secret } }) + "\n"));
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          let m: any;
          try { m = JSON.parse(line); } catch { return done(() => reject(new OwnerUnreachable(`koushi ${method}: not JSON`))); }
          if (m.type === "error") return done(() => reject(new OwnerSurfaceError(method, String(m.code), m.reason, m.message)));
          if (stage === "hello") {
            if (m.type !== "hello_ok") return done(() => reject(new OwnerUnreachable(`koushi ${method}: unexpected hello answer`)));
            stage = "request";
            sock.write(JSON.stringify({ type: "request", id: 1, method, params }) + "\n");
          } else if (m.type === "response") {
            if (m.ok) return done(() => resolve(m.result ?? {}));
            return done(() => reject(new OwnerSurfaceError(method, String(m.error?.code ?? "error"), m.error?.reason, m.error?.message)));
          }
        }
      });
    });
  }

  status() { return this.call("status"); }
  profileList() { return this.call("profile/list"); }
  async create(p: CreateProfile) {
    const r = await this.call("profile/create", { slot_account: p.slotAccount, template: p.template, label: p.label, senders: p.senders, rooms: p.rooms, ...(p.spaces?.length ? { spaces: p.spaces } : {}) });
    if (typeof r.profile_id !== "string") throw new OwnerUnreachable("koushi profile/create: no profile_id in the answer");
    return { profileId: r.profile_id as string, socketPath: r.socket_path as string | undefined, accountId: r.account_id as string | undefined };
  }
  async setSenders(profileId: string, senders: string[]) { await this.call("profile/set_senders", { profile_id: profileId, senders }); }
  async setRooms(profileId: string, rooms: string[], spaces: string[] = []) { await this.call("profile/set_rooms", { profile_id: profileId, rooms, spaces }); }
  async setWake(profileId: string, roomId: string, policy: "none" | "mentions") { await this.call("profile/set_wake", { profile_id: profileId, room_id: roomId, policy }); }
  async revoke(profileId: string) { return (await this.call("profile/revoke", { profile_id: profileId })).revoked === true; }
}
