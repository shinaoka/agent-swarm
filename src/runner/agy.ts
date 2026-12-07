import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { CliAdapter, CliEvent, CliExit, CliProcess } from "./adapter.js";

export interface AgyOptions {
  /** The program, e.g. ["/Users/hiroshi/.local/bin/agy"]. */
  command: string[];
  /** `--model`: agy's own name for it, e.g. "Gemini 4 Neon (Low)". */
  model?: string;
  /** `--effort`: low|medium|high|xhigh|max, when the model name does not carry it. */
  effort?: string;
  /** `--mode`: accept-edits | auto | plan. */
  mode?: string;
  /** More arguments, put last. */
  extraArgs?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}... [${s.length - n} more characters]` : s);

/** The flags of one turn: print mode, streaming JSON out, one prompt attached to the flag (agy reads `--print` as taking the prompt). */
export function agyArgs(o: AgyOptions, prompt: string, conversation?: string): string[] {
  return [
    `--print=${prompt}`, "--output-format", "stream-json",
    ...(conversation ? ["--conversation", conversation] : []),
    ...(o.model ? ["--model", o.model] : []),
    ...(o.effort ? ["--effort", o.effort] : []),
    ...(o.mode ? ["--mode", o.mode] : []),
    "--dangerously-skip-permissions",
    ...(o.extraArgs ?? []),
  ];
}

/**
 * One stdout line of agy's stream-json as events (checked against agy 1.5.25 on 2026-12-06): `{"event":"init",...}` first,
 * then `{"event":"step_update","step_update":{"state":"ACTIVE"|"DONE","step_type":"agent_response","text_delta":"...",
 * "usage":{...}}}`, and one `{"event":"result","result":{"status":"SUCCESS"|"ERROR","response":"...","num_turns":n,
 * "usage":{input_tokens,output_tokens,thinking_tokens,cache_read_tokens}}}` per turn.
 */
export function parseAgyLine(line: string): CliEvent[] {
  let m: any;
  try { m = JSON.parse(line); } catch { return [{ kind: "log", line: `cli stdout: ${clip(line)}` }]; }
  if (typeof m !== "object" || m === null) return [{ kind: "log", line: `cli stdout: ${clip(line)}` }];
  switch (m.event) {
    case "init":
      return [{ kind: "log", line: `init model=${m.init?.model ?? "?"} conversation=${m.conversation_id ?? "?"}` }];
    case "step_update": {
      const s = m.step_update ?? {};
      if (typeof s.text_delta === "string" && s.text_delta) return [{ kind: "log", line: clip(s.text_delta) }];
      if (s.state === "DONE" && s.step_type !== "agent_response" && s.step_type) return [{ kind: "log", line: `step ${s.step_type} done` }];
      return [];
    }
    case "result": {
      const r = m.result ?? {};
      const u = r.usage ?? {};
      const tokens = `tokens_in=${u.input_tokens ?? 0} tokens_out=${u.output_tokens ?? 0}${u.thinking_tokens ? ` thinking=${u.thinking_tokens}` : ""}${u.cache_read_tokens ? ` cache_read=${u.cache_read_tokens}` : ""}`;
      const ok = r.status === "SUCCESS";
      return [
        { kind: "log", line: `result status=${r.status ?? "?"} turns=${r.num_turns ?? 0} ${tokens}${r.error ? ` error=${clip(String(r.error), 400)}` : ""}` },
        { kind: "turn_end", ok, text: ok ? String(r.response ?? "") : String(r.error ?? "the CLI reported an error"), denials: [] },
      ];
    }
    default:
      return [{ kind: "log", line: `cli stdout: ${clip(line)}` }];
  }
}

/**
 * Antigravity's CLI: one process per turn, resumed by conversation id.
 *
 * Unlike claude and pi it has no long-lived session with NDJSON input (`--input-format stream-json` wants an envelope this
 * version does not document and refuses the plain forms), but it does keep a conversation: `--conversation <id>` continues
 * it, which is what the runner needs between turns. Each turn is a fresh process; the id from the first `init`/`result` line
 * is reused, so a worker keeps its context and a restart loses nothing but the turn that was running.
 */
export class AgyAdapter implements CliAdapter {
  readonly name = "agy";
  constructor(private readonly o: AgyOptions) {}

  spawn(): CliProcess {
    const listeners: Array<(e: CliEvent) => void> = [];
    let conversation: string | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let finished = false;
    let killed = false;
    let resolveExit!: (x: CliExit) => void;
    const exit = new Promise<CliExit>((r) => { resolveExit = r; });
    const emit = (e: CliEvent) => { for (const l of listeners) l(e); };

    const run = (prompt: string) => {
      const args = agyArgs(this.o, prompt, conversation);
      let sawResult = false;
      child = spawn(this.o.command[0], [...this.o.command.slice(1), ...args], { cwd: this.o.cwd, env: this.o.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
      const tail: string[] = [];
      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        const events = parseAgyLine(line);
        if (events.some((e) => e.kind === "turn_end")) sawResult = true;
        for (const e of events) {
          if (e.kind === "log") {
            const m = /conversation=([0-9a-f-]{8,})/.exec(e.line);
            if (m) conversation = m[1];
          }
          emit(e);
        }
        const res = /"conversation_id":"([0-9a-f-]{8,})"/.exec(line);
        if (res) conversation = res[1];
      });
      createInterface({ input: child.stderr! }).on("line", (l) => { tail.push(l); if (tail.length > 20) tail.shift(); });
      child.once("error", (e) => { emit({ kind: "log", line: `spawn failed: ${(e as Error).message}` }); });
      child.once("close", (code, signal) => {
        // One process per turn: a clean close after a result is the turn ending, not the session dying — the next turn
        // starts a new process with `--conversation`. Only a turn that produced no result, or a kill, ends the worker.
        if (finished) return;
        if (!sawResult || killed) {
          finished = true;
          resolveExit({ code, signal, stderrTail: [...tail] });
        } else if (code !== 0 && code !== null) {
          emit({ kind: "log", line: `turn process exited ${code} after a result; continuing` });
        }
      });
    };

    return {
      onEvent: (cb) => { listeners.push(cb); },
      sendTurn: (text) => { run(text); },
      kill: () => {
        // A per-turn process is often already gone when the runner stops (the turn ended, the worker was released): the
        // `exit` promise must still resolve, or the run awaits it for ever and Node ends with "unsettled top-level await"
        // (exit 13) — measured on primerose the first time a worker took a second turn (2026-12-07).
        if (finished) return;
        const c = child;
        if (!c || c.exitCode !== null || c.signalCode !== null) { finished = true; resolveExit({ code: c?.exitCode ?? null, signal: c?.signalCode ?? "SIGTERM", stderrTail: [] }); return; }
        killed = true;
        c.kill("SIGTERM");
        const t = setTimeout(() => c.kill("SIGKILL"), this.o.killGraceMs ?? 5000);
        t.unref();
      },
      exit,
    };
  }
}
