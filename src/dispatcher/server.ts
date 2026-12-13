import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { AuditLine, DispatchAudit, Outcome, safeArgs } from "./audit.js";

/** What the program answered, and what goes in the audit line. A `refused` or `failed` verdict carries its reason to the caller. */
export type Verdict =
  | { outcome: "granted"; result: unknown; reason?: string }
  | { outcome: "refused" | "failed"; reason: string; message: string };

export type Handler = (caller: string, request: string, args: Record<string, unknown>) => Promise<Verdict>;

export const SOCKET_NAME = "dispatcher.sock";
const MAX_LINE = 1 << 20;
const HANDSHAKE_MS = 5_000;
const IDLE_MS = 5 * 60_000;
/** `sun_path` is 104 bytes on macOS, 108 on Linux. */
const SUN_PATH_LIMIT = process.platform === "darwin" ? 104 : 108;

export const socketPath = (dir: string) => join(dir, SOCKET_NAME);
export const callerSecretPath = (dir: string, caller: string) => join(dir, "callers", `${caller}.secret`);

const digest = (s: string) => createHash("sha256").update(s).digest();

/**
 * The dispatcher's socket. A caller is identified by its own secret, held in `callers/<name>.secret` (0600, in a
 * 0700 directory): whoever can read that file speaks as that caller, and nobody else. The superagent is given
 * only its own file, so it cannot speak as another caller. (Node cannot read the peer's uid from a Unix socket;
 * the directory mode and the secret are the identification. Two programs of one OS user are therefore separated
 * by the secret alone: run the dispatcher as its own user to separate them by the OS.)
 *
 * Requests are served one at a time, so a limit like `max_concurrent` cannot be passed by two at once.
 */
export class DispatcherServer {
  private server?: net.Server;
  private secrets = new Map<string, Buffer>();
  private chain: Promise<unknown> = Promise.resolve();
  private conns = new Set<net.Socket>();

  constructor(private o: { dir: string; callers: string[]; handler: Handler; audit: DispatchAudit }) {}

  /** Create the directory and one secret per caller (an existing secret is kept), and listen. */
  async start(): Promise<void> {
    const { dir } = this.o;
    const path = socketPath(dir);
    if (Buffer.byteLength(path) >= SUN_PATH_LIMIT - 1) throw new Error(`dispatcher: socket path is too long (${Buffer.byteLength(path)} bytes, limit ${SUN_PATH_LIMIT - 2}): choose a shorter --state: ${path}`);
    mkdirSync(join(dir, "callers"), { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    chmodSync(join(dir, "callers"), 0o700);
    if (!this.o.audit.writable()) throw new Error("dispatcher: dispatch.jsonl cannot be written; not starting");
    for (const c of this.o.callers) {
      const f = callerSecretPath(dir, c);
      if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
      chmodSync(f, 0o600);
      this.secrets.set(c, digest(readFileSync(f, "utf8").trim()));
    }
    rmSync(path, { force: true });
    this.server = net.createServer((s) => this.connection(s));
    await new Promise<void>((res, rej) => {
      this.server!.once("error", rej);
      this.server!.listen(path, () => res());
    });
    chmodSync(path, 0o600);
  }

  async stop(): Promise<void> {
    for (const c of this.conns) c.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    rmSync(socketPath(this.o.dir), { force: true });
  }

  private log(line: Omit<AuditLine, "time">): boolean {
    try {
      this.o.audit.record(line);
      return true;
    } catch (e) {
      console.error(`[dispatcher] cannot write dispatch.jsonl: ${(e as Error).message}`);
      return false;
    }
  }

  private connection(sock: net.Socket): void {
    this.conns.add(sock);
    sock.on("close", () => this.conns.delete(sock));
    sock.on("error", () => sock.destroy());
    let caller: string | undefined;
    let buf = "";
    sock.setTimeout(HANDSHAKE_MS, () => {
      if (!caller) this.log({ caller: "?", request: "hello", args: {}, outcome: "refused", reason: "handshake_timeout" });
      sock.destroy();
    });
    const send = (m: unknown) => sock.write(JSON.stringify(m) + "\n");
    let queue = Promise.resolve();
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.length > MAX_LINE) return void sock.destroy();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        queue = queue.then(() => this.frame(line, sock, send, caller, (c) => { caller = c; sock.setTimeout(IDLE_MS); }));
      }
    });
  }

  private async frame(line: string, sock: net.Socket, send: (m: unknown) => void, caller: string | undefined, authed: (c: string) => void): Promise<void> {
    let m: any;
    try { m = JSON.parse(line); } catch { m = undefined; }
    if (!caller) {
      // The hello. Every way of failing it gets the same answer and audit line, so a peer cannot tell which part was wrong.
      const name = typeof m?.caller === "string" && this.secrets.has(m.caller) ? m.caller : undefined;
      const want = name ? this.secrets.get(name)! : digest("no such caller");
      const ok = m?.type === "hello" && typeof m.secret === "string" && timingSafeEqual(digest(m.secret), want) && name !== undefined;
      if (!ok) {
        this.log({ caller: name ?? "?", request: "hello", args: {}, outcome: "refused", reason: "bad_credential" });
        send({ type: "error", reason: "bad_credential", message: "the caller or its secret was refused" });
        sock.end();
        return;
      }
      authed(name!);
      send({ type: "hello_ok", caller: name });
      return;
    }
    const id = typeof m?.id === "number" ? m.id : 0;
    const request = typeof m?.request === "string" ? m.request : "?";
    const args = m?.args && typeof m.args === "object" && !Array.isArray(m.args) ? (m.args as Record<string, unknown>) : {};
    let v: Verdict;
    if (typeof m?.request !== "string") v = { outcome: "refused", reason: "bad_request", message: "a request is {id, request, args}" };
    else if (!this.o.audit.writable()) v = { outcome: "refused", reason: "audit_unavailable", message: "dispatch.jsonl cannot be written, so nothing is served" };
    else {
      const run = this.chain.then(() => this.o.handler(caller, request, args));
      this.chain = run.catch(() => undefined);
      try {
        v = await run;
      } catch (e) {
        // A bug in a handler is not an answer: report it as a failure without its internals.
        console.error(`[dispatcher] ${request}: ${(e as Error).stack ?? e}`);
        v = { outcome: "failed", reason: "internal_error", message: "the dispatcher failed; see its log" };
      }
    }
    const outcome: Outcome = v.outcome;
    this.log({
      caller, request: request.slice(0, 40), args: safeArgs(request, args), outcome,
      reason: v.outcome === "granted" ? (v.reason ?? "ok") : v.reason,
      ...(v.outcome !== "granted" && typeof (v as { message?: string }).message === "string" ? { detail: (v as { message: string }).message.slice(0, 300) } : {}),
    });
    send(v.outcome === "granted" ? { id, ok: true, result: v.result } : { id, ok: false, reason: v.reason, message: v.message });
  }
}
