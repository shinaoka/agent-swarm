import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OwnerClient, OwnerSurfaceError, OwnerUnreachable, isOwnerReason } from "../src/dispatcher/koushi-owner.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { tmp } from "./helpers.js";

/** A stand-in for Koushi's owner.sock: checks the hello, answers requests from a table. */
function fakeSurface(dir: string, answer: (method: string, params: any) => any) {
  const seen: any[] = [];
  const server = net.createServer((s) => {
    let buf = "";
    let hello = false;
    s.on("data", (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        seen.push(m);
        if (!hello) {
          hello = true;
          const good = m.type === "hello" && m.protocol === 2 && m.credential_id === "dlg_abc" && m.proof?.kind === "secret" && m.proof.secret === "S3CRET";
          s.write(JSON.stringify(good ? { type: "hello_ok", protocol: 2, connection_id: "owner-1", app_version: "0" } : { type: "error", code: "unauthorized", message: "refused", reason: "owner_credential" }) + "\n");
          if (!good) s.end();
        } else {
          const r = answer(m.method, m.params);
          s.write(JSON.stringify({ type: "response", id: m.id, ...(r.error ? { ok: false, error: r.error } : { ok: true, result: r.result }) }) + "\n");
        }
      }
    });
  });
  return { seen, listen: () => new Promise<void>((r) => server.listen(join(dir, "owner.sock"), () => r())), close: () => server.close() };
}

let dir: string;
let surface: ReturnType<typeof fakeSurface> | undefined;
beforeEach(() => {
  resetProcessRole();
  declareProcess("dispatcher");
  dir = tmp();
  writeFileSync(join(dir, "delegate.json"), JSON.stringify({ schema: 1, credential_id: "dlg_abc", secret_verifier: "x" }));
  writeFileSync(join(dir, "delegate.secret"), "S3CRET\n");
});
afterEach(() => surface?.close());

describe("the Koushi owner client", () => {
  it("says hello with the delegate credential and makes the requests of the surface, by their wire names", async () => {
    surface = fakeSurface(dir, (method) => ({ result: method === "profile/create" ? { profile_id: "prof_1", socket_path: "/s", account_id: "account:@w1:x" } : method === "profile/revoke" ? { revoked: true } : method === "profile/list" ? { profiles: [], held_slots: [] } : { profile_id: "prof_1" } }));
    await surface.listen();
    const c = new OwnerClient({ ownerDir: dir });
    expect(await c.create({ slotAccount: "@w1:x", template: "worker", label: "w1", senders: ["@sa:x"], rooms: ["!r:x"] })).toEqual({ profileId: "prof_1", socketPath: "/s", accountId: "account:@w1:x" });
    await c.setSenders("prof_1", ["@sa:x"]);
    await c.setRooms("prof_1", ["!r:x"]);
    await c.setWake("prof_1", "!r:x", "mentions");
    expect(await c.revoke("prof_1")).toBe(true);
    expect(await c.profileList()).toEqual({ profiles: [], held_slots: [] });
    await c.status();
    const reqs = surface.seen.filter((m) => m.type === "request");
    expect(reqs.map((m) => m.method)).toEqual(["profile/create", "profile/set_senders", "profile/set_rooms", "profile/set_wake", "profile/revoke", "profile/list", "status"]);
    expect(reqs[0].params).toEqual({ slot_account: "@w1:x", template: "worker", label: "w1", senders: ["@sa:x"], rooms: ["!r:x"] });
    expect(reqs[3].params).toEqual({ profile_id: "prof_1", room_id: "!r:x", policy: "mentions" });
  });

  it("surfaces the surface's refusals as typed errors", async () => {
    const reasons = ["slot_held", "sender_outside_ceiling", "joined_outside_scope", "room_not_joined"];
    let i = 0;
    surface = fakeSurface(dir, () => ({ error: { code: "conflict", message: "no", reason: reasons[i++] } }));
    await surface.listen();
    const c = new OwnerClient({ ownerDir: dir });
    for (const r of reasons) {
      const e = await c.create({ slotAccount: "@w1:x", template: "worker", label: "w", senders: ["@a:x"], rooms: ["!r:x"] }).catch((x) => x);
      expect(e).toBeInstanceOf(OwnerSurfaceError);
      expect(e).toMatchObject({ reason: r, code: "conflict", method: "profile/create" });
    }
    expect(isOwnerReason("slot_held")).toBe(true);
    expect(isOwnerReason("made_up")).toBe(false);
  });

  it("a reason it does not know is `unknown` and keeps its token", async () => {
    surface = fakeSurface(dir, () => ({ error: { code: "internal", message: "m", reason: "brand_new" } }));
    await surface.listen();
    const e = await new OwnerClient({ ownerDir: dir }).status().catch((x) => x);
    expect(e).toMatchObject({ reason: "unknown", rawReason: "brand_new" });
  });

  it("a wrong secret is owner_credential; a missing socket or credential is OwnerUnreachable, not a refusal", async () => {
    surface = fakeSurface(dir, () => ({ result: {} }));
    await surface.listen();
    writeFileSync(join(dir, "delegate.secret"), "WRONG\n");
    expect(await new OwnerClient({ ownerDir: dir }).status().catch((x) => x)).toMatchObject({ reason: "owner_credential" });
    const empty = tmp();
    expect(await new OwnerClient({ ownerDir: empty }).status().catch((x) => x)).toBeInstanceOf(OwnerUnreachable);
    mkdirSync(join(empty, "x"));
    writeFileSync(join(empty, "delegate.json"), JSON.stringify({ credential_id: "dlg_abc" }));
    writeFileSync(join(empty, "delegate.secret"), "S3CRET\n");
    expect(await new OwnerClient({ ownerDir: empty }).status().catch((x) => x)).toBeInstanceOf(OwnerUnreachable);   // no owner.sock
  });

  it("is not usable by the superagent's process, nor by one that never declared itself", () => {
    resetProcessRole();
    expect(() => new OwnerClient({ ownerDir: dir })).toThrow(/dispatcher's alone/);
    declareProcess("superagent");
    expect(() => new OwnerClient({ ownerDir: dir })).toThrow(/this process is the superagent/);
    expect(() => declareProcess("dispatcher")).toThrow(/already the superagent/);
  });
});
