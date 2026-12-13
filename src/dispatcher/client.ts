import { readFileSync } from "node:fs";
import net from "node:net";
import { WorkerPort } from "../tools/context.js";
import { callerSecretPath, socketPath } from "./server.js";

/** The dispatcher said no. `reason` is its token (`concurrency_limit`, `needs_owner`, `koushi_slot_held`, ...). */
export class DispatcherRefused extends Error {
  constructor(readonly request: string, readonly reason: string, message: string) {
    super(`the dispatcher refused ${request} [${reason}]: ${message}`);
  }
}

/** What the superagent reads after `worker_spawn`. A slot that held unpushed work is reported here, with whom to tell: nothing else tells the model. */
export function spawnText(r: any): string {
  const left = r.leftover
    ? `\n\nATTENTION: ${r.leftover.message}. Found: ${(r.leftover.leftovers ?? []).map((l: any) => `${l.dir} (${(l.reasons ?? []).join(", ")})`).join("; ")}. Tell: ${(r.leftover.notify ?? []).join(", ")} (the ball for that work is with that lead). Nothing was deleted.`
    : "";
  return `started worker ${r.name} (kind ${r.kind} on ${r.machine}, cwd ${r.cwd}${r.repos?.length ? `, repositories ${r.repos.join(" ")}${r.read_only?.length ? ` (read only: ${r.read_only.join(" ")})` : ""}` : ""}). Its Matrix account is ${r.account}. ${r.thread_root ? `Its job thread is ${r.thread_root} in the lead's work room ${r.room}, opened with the brief: the lead follows up there.` : "Mention it in a thread of the work room to give it its job."}${left}`;
}

const TIMEOUT_MS = 120_000;

/**
 * The superagent's side of the dispatcher's socket: the `worker_*` tools call this. It holds one caller's secret
 * (`callers/<caller>.secret`, read on every call) and nothing else: no Koushi credential, no SSH key, and it
 * does not import the code that uses them. Errors carry the dispatcher's reason.
 */
export class DispatcherClient implements WorkerPort {
  constructor(private o: { dir: string; caller?: string; /** only for tests: another secret than the caller's own file */ secret?: string; timeoutMs?: number }) {}

  private async call(request: string, args: Record<string, unknown> = {}): Promise<any> {
    const caller = this.o.caller ?? "superagent";
    let secret = this.o.secret;
    if (secret === undefined) {
      try { secret = readFileSync(callerSecretPath(this.o.dir, caller), "utf8").trim(); } catch { throw new Error(`the dispatcher's secret for ${caller} cannot be read (${callerSecretPath(this.o.dir, caller)}): has the dispatcher been started?`); }
    }
    const path = socketPath(this.o.dir);
    const timeoutMs = this.o.timeoutMs ?? TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(path);
      let buf = "";
      let authed = false;
      const done = (f: () => void) => { clearTimeout(timer); sock.destroy(); f(); };
      const timer = setTimeout(() => done(() => reject(new Error(`the dispatcher did not answer ${request} in ${timeoutMs} ms`))), timeoutMs);
      sock.on("error", (e) => done(() => reject(new Error(`the dispatcher is not reachable at ${path}: ${e.message}`))));
      sock.on("close", () => done(() => reject(new Error(`the dispatcher closed the connection during ${request}`))));
      sock.on("connect", () => sock.write(JSON.stringify({ type: "hello", caller, secret }) + "\n"));
      sock.on("data", (d) => {
        buf += d.toString("utf8");
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          let m: any;
          try { m = JSON.parse(buf.slice(0, i)); } catch { return done(() => reject(new Error("the dispatcher sent something that is not JSON"))); }
          buf = buf.slice(i + 1);
          if (m.type === "error") return done(() => reject(new DispatcherRefused("hello", String(m.reason ?? "error"), String(m.message ?? ""))));
          if (!authed) {
            authed = true;
            sock.write(JSON.stringify({ id: 1, request, args }) + "\n");
          } else if (m.ok === true) return done(() => resolve(m.result));
          else return done(() => reject(new DispatcherRefused(request, String(m.reason ?? "error"), String(m.message ?? ""))));
        }
      });
    });
  }

  async spawn(a: { kind: string; slot?: string; repos?: string[]; approval?: string; lead?: string; step?: string; brief?: string }) {
    const r = await this.call("worker_spawn", a);
    return spawnText(r);
  }
  async list() {
    const r = (await this.call("worker_list")) as any[];
    // name, kind, state, machine, what it works on, cwd, when — the work first, because that is what the reader needs.
    return r.length ? r.map((w) => {
      const work = [w.repo, w.step].filter(Boolean).join(" ");
      return `${w.name}\t${w.kind}\t${w.state}\t${w.machine}\t${work}\t${w.cwd ?? ""}\tstarted ${w.started_at}${w.ended_at ? `, ended ${w.ended_at}` : ""}`;
    }).join("\n") : "no workers";
  }
  /** A lead's program: the table of the workers that work for it (`name kind state machine`, state `running` or `ended`). Only the caller `lead-<lead>` may ask. */
  async leadWorkers(): Promise<string> {
    const reply = (await this.call("lead_workers")) as any;
    const r = (Array.isArray(reply) ? reply : reply?.workers ?? []) as any[];
    return r.map((w) => `${w.name}\t${w.kind}\t${w.state}\t${w.machine}${w.step ? `\t${w.step}` : ""}`).join("\n");
  }
  /** The same list as records, for a caller that has to reason about a worker's step rather than print it. */
  async leadWorkerRecords(): Promise<Array<{ name: string; kind: string; state: string; machine: string; step?: string }>> {
    const reply = (await this.call("lead_workers")) as any;
    return (Array.isArray(reply) ? reply : reply?.workers ?? []) as any[];
  }
  /**
   * Free slots per kind for this lead, and its own occupancy against the target (#132). A lead that is below its target while a
   * slot is free is a reason to act: that is what keeps idle capacity from going unnoticed.
   */
  async capacity(): Promise<{ capacity: Record<string, number>; occupancy: { running: number; target?: number } }> {
    const reply = (await this.call("lead_workers")) as any;
    return { capacity: reply?.capacity ?? {}, occupancy: reply?.occupancy ?? { running: 0 } };
  }

  async tail(a: { name: string; lines?: number }) { return String(await this.call("worker_tail", a)); }
  async send(a: { name: string; text: string }) { return String(await this.call("worker_send", a)); }
  async kill(a: { name: string }) { return String(await this.call("worker_kill", a)); }
  /** What this caller may do and how much it runs; not a worker tool. */
  status() { return this.call("status"); }
}
