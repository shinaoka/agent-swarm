import { spawn } from "node:child_process";

export interface ProcessResult { code: number; out: string; err: string; reason?: "timeout" | "output" }

/**
 * Run a program with its stdin closed (or fed `stdin` and then closed), a timeout and a cap on its output. Over either
 * limit the whole process group is killed and the result says which. Nothing here throws.
 */
export function runProcess(file: string, args: string[], o: { cwd: string; stdin?: string; timeoutMs: number; maxBytes: number; env?: NodeJS.ProcessEnv }): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    } catch (e) {
      return resolve({ code: 127, out: "", err: String((e as Error).message) });
    }
    const out: Buffer[] = [];
    let size = 0, err = "", done = false;
    const kill = () => { try { process.kill(-child.pid!, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
    const finish = (r: ProcessResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => { kill(); finish({ code: 124, out: "", err: `timed out after ${o.timeoutMs / 1000} s`, reason: "timeout" }); }, o.timeoutMs);
    child.stdout!.on("data", (b: Buffer) => {
      size += b.length;
      if (size > o.maxBytes) { kill(); return finish({ code: 125, out: "", err: `output over ${o.maxBytes} bytes`, reason: "output" }); }
      out.push(b);
    });
    child.stderr!.on("data", (b: Buffer) => { if (err.length < 2000) err += b.toString("utf8").slice(0, 2000 - err.length); });
    child.on("error", (e) => finish({ code: 127, out: "", err: e.message }));
    child.on("close", (code) => finish({ code: code ?? 1, out: Buffer.concat(out).toString("utf8"), err }));
    child.stdin!.on("error", () => { /* the script did not read its input */ });
    child.stdin!.end(o.stdin ?? "");
  });
}
