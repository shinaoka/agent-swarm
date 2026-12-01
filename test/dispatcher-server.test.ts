import { mkdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DispatchAudit } from "../src/dispatcher/audit.js";
import { callerSecretPath, DispatcherServer, Handler, socketPath } from "../src/dispatcher/server.js";
import { readJsonl } from "../src/util.js";
import { tmp } from "./helpers.js";

/** A line-oriented client for the socket. */
async function connect(dir: string) {
  const s = net.createConnection(socketPath(dir));
  await new Promise((r) => s.once("connect", r));
  let buf = "";
  const waiting: Array<(m: any) => void> = [];
  s.on("data", (d) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); waiting.shift()?.(m); }
  });
  const next = () => new Promise<any>((r) => waiting.push(r));
  return {
    sock: s,
    say: (m: unknown) => { const p = next(); s.write(JSON.stringify(m) + "\n"); return p; },
    close: () => s.destroy(),
  };
}

let server: DispatcherServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

async function boot(handler: Handler, callers = ["superagent", "other"]) {
  const dir = tmp();
  const auditFile = join(dir, "dispatch.jsonl");
  server = new DispatcherServer({ dir, callers, handler, audit: new DispatchAudit(auditFile) });
  await server.start();
  const secret = (c: string) => readFileSync(callerSecretPath(dir, c), "utf8").trim();
  return { dir, auditFile, secret, lines: () => readJsonl<any>(auditFile) };
}

describe("the dispatcher's socket", () => {
  it("keeps its directory and each caller's secret private", async () => {
    const { dir } = await boot(async () => ({ outcome: "granted", result: "x" }));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(callerSecretPath(dir, "superagent")).mode & 0o777).toBe(0o600);
    expect(statSync(socketPath(dir)).mode & 0o777).toBe(0o600);
  });

  it("serves a caller that holds its secret, and records the request", async () => {
    const calls: any[] = [];
    const b = await boot(async (caller, request, args) => { calls.push([caller, request, args]); return { outcome: "granted", result: "listed" }; });
    const c = await connect(b.dir);
    expect(await c.say({ type: "hello", caller: "superagent", secret: b.secret("superagent") })).toMatchObject({ type: "hello_ok" });
    expect(await c.say({ id: 1, request: "worker_list", args: {} })).toEqual({ id: 1, ok: true, result: "listed" });
    expect(calls).toEqual([["superagent", "worker_list", {}]]);
    c.close();
    expect(b.lines()).toMatchObject([{ caller: "superagent", request: "worker_list", outcome: "granted", reason: "ok" }]);
  });

  it("a refusal carries its reason to the caller and is audited", async () => {
    const b = await boot(async () => ({ outcome: "refused", reason: "concurrency_limit", message: "3rd claude" }));
    const c = await connect(b.dir);
    await c.say({ type: "hello", caller: "superagent", secret: b.secret("superagent") });
    expect(await c.say({ id: 7, request: "worker_spawn", args: { kind: "claude", slot: "w1" } })).toEqual({ id: 7, ok: false, reason: "concurrency_limit", message: "3rd claude" });
    expect(b.lines()).toMatchObject([{ request: "worker_spawn", args: { kind: "claude", slot: "w1" }, outcome: "refused", reason: "concurrency_limit" }]);
  });

  it("a process holding the superagent's secret cannot speak as another caller", async () => {
    let called = false;
    const b = await boot(async () => { called = true; return { outcome: "granted", result: "" }; });
    const c = await connect(b.dir);
    const r = await c.say({ type: "hello", caller: "other", secret: b.secret("superagent") });
    expect(r).toMatchObject({ type: "error", reason: "bad_credential" });
    // an unknown caller, a wrong secret and no hello look the same
    for (const hello of [{ type: "hello", caller: "nobody", secret: "x" }, { type: "hello", caller: "superagent", secret: "wrong" }, { id: 1, request: "worker_list" }]) {
      const d = await connect(b.dir);
      expect(await d.say(hello)).toMatchObject({ type: "error", reason: "bad_credential" });
    }
    expect(called).toBe(false);
    expect(b.lines().map((l) => [l.caller, l.request, l.outcome, l.reason])).toEqual([
      ["other", "hello", "refused", "bad_credential"], ["?", "hello", "refused", "bad_credential"],
      ["superagent", "hello", "refused", "bad_credential"], ["?", "hello", "refused", "bad_credential"],
    ]);
  });

  it("no secret, approval token or typed text ever reaches dispatch.jsonl", async () => {
    const b = await boot(async (_c, request) => (request === "worker_send" ? { outcome: "granted", result: "ok" } : { outcome: "refused", reason: "needs_owner", message: "m" }));
    const c = await connect(b.dir);
    await c.say({ type: "hello", caller: "superagent", secret: b.secret("superagent") });
    await c.say({ id: 1, request: "worker_spawn", args: { kind: "advisor", slot: "k", approval: "TOKEN-123", secret: "SNEAKY" } });
    await c.say({ id: 2, request: "worker_send", args: { name: "k", text: "my password is hunter2" } });
    const bad = await connect(b.dir);
    await bad.say({ type: "hello", caller: "superagent", secret: "GUESSED-SECRET" });
    const raw = readFileSync(b.auditFile, "utf8");
    for (const s of ["TOKEN-123", "SNEAKY", "hunter2", "GUESSED-SECRET", b.secret("superagent"), b.secret("other")]) expect(raw).not.toContain(s);
    expect(b.lines().find((l) => l.request === "worker_send").args).toEqual({ name: "k", text_length: 22 });
    expect(b.lines().find((l) => l.request === "worker_spawn").args).toEqual({ kind: "advisor", slot: "k", approval: "present" });
  });

  it("serves one request at a time, so a limit cannot be raced", async () => {
    let active = 0, peak = 0;
    const b = await boot(async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; return { outcome: "granted", result: "" }; });
    const cs = await Promise.all([connect(b.dir), connect(b.dir), connect(b.dir)]);
    await Promise.all(cs.map((c) => c.say({ type: "hello", caller: "superagent", secret: b.secret("superagent") })));
    await Promise.all(cs.map((c, i) => c.say({ id: i, request: "worker_list" })));
    expect(peak).toBe(1);
  });

  it("a handler that throws answers internal_error without its message, and a malformed request is refused", async () => {
    const b = await boot(async () => { throw new Error("secret internals"); });
    const c = await connect(b.dir);
    await c.say({ type: "hello", caller: "superagent", secret: b.secret("superagent") });
    const r = await c.say({ id: 1, request: "worker_list" });
    expect(r).toMatchObject({ ok: false, reason: "internal_error" });
    expect(JSON.stringify(r)).not.toContain("internals");
    expect(await c.say({ id: 2, args: {} })).toMatchObject({ ok: false, reason: "bad_request" });
  });

  it("does not start when dispatch.jsonl cannot be written, or the socket path is too long", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "dispatch.jsonl"));   // a directory where the file should be
    const s = new DispatcherServer({ dir, callers: ["superagent"], handler: async () => ({ outcome: "granted", result: "" }), audit: new DispatchAudit(join(dir, "dispatch.jsonl")) });
    await expect(s.start()).rejects.toThrow(/dispatch.jsonl cannot be written/);
    const long = new DispatcherServer({ dir: join(tmp(), "x".repeat(110)), callers: ["superagent"], handler: async () => ({ outcome: "granted", result: "" }), audit: new DispatchAudit(join(tmp(), "a.jsonl")) });
    await expect(long.start()).rejects.toThrow(/too long/);
  });
});
