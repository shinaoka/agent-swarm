import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/** The Tuwunel binary: $TUWUNEL, the build the author keeps, or the one on the PATH. */
export function tuwunelBinary(): string {
  const candidates = [process.env.TUWUNEL, join(homedir(), ".local/src/tuwunel/target/release/tuwunel")].filter((x): x is string => !!x);
  for (const c of candidates) if (existsSync(c)) return c;
  return "tuwunel";
}

/** A port nobody listens on now (the small race between closing it and the server binding it is accepted). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
  });
}

export interface AppserviceReg { id: string; url: string; asToken: string; hsToken: string; localpart: string; users: string[] }

export interface TuwunelOptions { dir: string; port: number; registrationToken: string; appservices: AppserviceReg[] }

/** The configuration of a throw-away server: localhost, one port, no federation, no encryption, registration by token, appservices inline. */
export function tuwunelConfig(o: TuwunelOptions): string {
  const lines = [
    `[global]`, `server_name = "localhost"`, `database_path = "${join(o.dir, "db")}"`,
    `[global.http.listen]`, `address = ["127.0.0.1"]`, `port = ${o.port}`,
    `[global.federation]`, `enable = false`,
    `[global.registration]`, `enable = true`, `token = "${o.registrationToken}"`,
    `[global.encryption]`, `allow = false`,
  ];
  for (const a of o.appservices) {
    lines.push(`[global.appservice.${a.id}]`, `url = "${a.url}"`, `as_token = "${a.asToken}"`, `hs_token = "${a.hsToken}"`, `sender_localpart = "${a.localpart}"`, `rate_limited = false`);
    for (const re of a.users) lines.push(`[[global.appservice.${a.id}.users]]`, `exclusive = true`, `regex = '${re}'`);
  }
  return lines.join("\n") + "\n";
}

export class Tuwunel {
  private child?: ChildProcess;
  readonly url: string;
  readonly logFile: string;
  constructor(private o: TuwunelOptions) {
    this.url = `http://127.0.0.1:${o.port}`;
    this.logFile = join(o.dir, "tuwunel.log");
  }

  async start(): Promise<void> {
    const conf = join(this.o.dir, "tuwunel.toml");
    writeFileSync(conf, tuwunelConfig(this.o), { mode: 0o600 });
    const out = openSync(this.logFile, "a");
    this.child = spawn(tuwunelBinary(), ["--config", conf], { stdio: ["ignore", out, out], env: { ...process.env, RUST_BACKTRACE: "0" } });
    let exited: number | null | undefined;
    this.child.once("exit", (c) => { exited = c; });
    const t0 = Date.now();
    for (;;) {
      if (exited !== undefined) throw new Error(`tuwunel exited with ${exited} at startup:\n${this.log().slice(-2000)}`);
      try { if ((await fetch(`${this.url}/_matrix/client/versions`)).ok) return; } catch { /* not up yet */ }
      if (Date.now() - t0 > 30_000) throw new Error(`tuwunel did not answer in 30 s:\n${this.log().slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  log(): string { try { return readFileSync(this.logFile, "utf8"); } catch { return ""; } }

  /** SIGTERM and wait for the exit (the database closes cleanly), SIGKILL after 10 s. */
  async stop(): Promise<void> {
    const c = this.child;
    if (!c || c.exitCode !== null || c.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const k = setTimeout(() => c.kill("SIGKILL"), 10_000);
      c.once("exit", () => { clearTimeout(k); resolve(); });
      c.kill("SIGTERM");
    });
  }

  /** Synchronous last resort for `process.on("exit")`. */
  killNow(): void { try { this.child?.kill("SIGKILL"); } catch { /* gone */ } }
}

/** A Matrix client for a real user: what the owner's own client does. */
export class User {
  token = "";
  constructor(readonly hs: string, readonly id: string) {}

  private async call(method: string, path: string, body?: unknown, token = this.token): Promise<any> {
    const res = await fetch(`${this.hs}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    const j = text ? JSON.parse(text) : {};
    if (!res.ok && !(res.status === 401 && j.flows)) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return j;
  }

  /** Registration with the server's registration token (the interactive-auth flow `m.login.registration_token`). */
  async register(password: string, registrationToken: string): Promise<void> {
    const username = this.id.slice(1, this.id.indexOf(":"));
    const first = await this.call("POST", "/_matrix/client/v3/register", { username, password });
    const r = await this.call("POST", "/_matrix/client/v3/register", { username, password, auth: { type: "m.login.registration_token", token: registrationToken, session: first.session } });
    if (!r.access_token) throw new Error(`registration of ${this.id} gave no token: ${JSON.stringify(r)}`);
    this.token = r.access_token;
  }

  async createRoom(o: { name?: string; invite: string[]; direct?: boolean }): Promise<string> {
    const r = await this.call("POST", "/_matrix/client/v3/createRoom", {
      ...(o.name ? { name: o.name } : {}), invite: o.invite, preset: o.direct ? "trusted_private_chat" : "private_chat", ...(o.direct ? { is_direct: true } : {}), creation_content: { "m.federate": false },
    });
    return r.room_id;
  }

  /** A message; `mentions` go in `m.mentions` (what wakes an agent), `thread` makes it a reply in that thread. Returns the event id. */
  async say(room: string, body: string, o: { mentions?: string[]; thread?: string } = {}): Promise<string> {
    const content: Record<string, unknown> = { msgtype: "m.text", body, "m.mentions": { user_ids: o.mentions ?? [] } };
    if (o.thread) content["m.relates_to"] = { rel_type: "m.thread", event_id: o.thread, is_falling_back: true, "m.in_reply_to": { event_id: o.thread } };
    const r = await this.call("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/send/m.room.message/${crypto.randomUUID()}`, content);
    return r.event_id;
  }

  /** Every message of a room, oldest first. */
  async messages(room: string): Promise<Array<{ event_id: string; sender: string; body: string; mentions?: string[]; thread?: string }>> {
    const r = await this.call("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/messages?dir=f&limit=500&filter=${encodeURIComponent(JSON.stringify({ types: ["m.room.message"] }))}`);
    return (r.chunk as any[]).filter((e) => e.type === "m.room.message").map((e) => ({
      event_id: e.event_id, sender: e.sender, body: e.content.body, mentions: e.content["m.mentions"]?.user_ids,
      thread: e.content["m.relates_to"]?.rel_type === "m.thread" ? e.content["m.relates_to"].event_id : undefined,
    }));
  }

  async members(room: string): Promise<string[]> {
    return Object.keys((await this.call("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/joined_members`)).joined ?? {}).sort();
  }

  async event(room: string, id: string): Promise<any> {
    return this.call("GET", `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/event/${encodeURIComponent(id)}`);
  }
}
