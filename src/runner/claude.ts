import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { CliAdapter, CliEvent, CliExit, CliProcess } from "./adapter.js";

export interface ClaudeOptions {
  /** The program and its fixed arguments, e.g. ["claude"]. The streaming flags are appended. */
  command: string[];
  /** `--permission-mode`: acceptEdits, dontAsk, auto, ... Decided per kind, so no prompt can appear. */
  permissionMode?: string;
  /** `--allowedTools` entries, in permission-rule syntax, e.g. `Bash(git *)`. */
  allowedTools?: string[];
  /** A `--mcp-config` JSON string, for the optional matrix tools. */
  mcpConfig?: string;
  /** More arguments, put last. */
  extraArgs?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

/** The flags: headless, streaming JSON in and out (the process stays alive between turns; `--verbose` is required for stream-json output). */
export function claudeArgs(o: ClaudeOptions): string[] {
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    ...(o.permissionMode ? ["--permission-mode", o.permissionMode] : []),
    ...(o.allowedTools?.length ? ["--allowedTools", o.allowedTools.join(",")] : []),
    ...(o.mcpConfig ? ["--mcp-config", o.mcpConfig] : []),
    ...(o.extraArgs ?? []),
  ];
}

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}... [${s.length - n} more characters]` : s);

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : JSON.stringify(b))).join("\n");
}

/**
 * One stdout line of `--output-format stream-json` as events. Message shapes, checked against claude 2.1.x on 2026-12-01
 * (`-p --input-format stream-json --output-format stream-json --verbose --model haiku --max-turns 1`, one input line
 * `{"type":"user","message":{"role":"user","content":"..."}}`): `{"type":"system","subtype":"init",...}` first, then
 * `system` lines (`commands_changed`, `post_turn_summary`) and `{"type":"rate_limit_event",...}` that carry nothing for us,
 * `{"type":"assistant","message":{"content":[{"type":"text"|"tool_use",...}],...}}`,
 * `{"type":"user","message":{"content":[{"type":"tool_result",...}]}}`, and at the end of each turn
 * `{"type":"result","subtype":"success"|"error_*","is_error":bool,"result":"<final text>","num_turns":n,"terminal_reason":"completed",
 *   "stop_reason":"end_turn","permission_denials":[{"tool_name":...}],"total_cost_usd":x,...}`.
 * `result` is absent on some errors; `terminal_reason` and the cost are only logged.
 */
export function parseClaudeLine(line: string): CliEvent[] {
  let m: any;
  try { m = JSON.parse(line); } catch { return [{ kind: "log", line: `cli stdout: ${clip(line)}` }]; }
  if (typeof m !== "object" || m === null) return [{ kind: "log", line: `cli stdout: ${clip(line)}` }];
  switch (m.type) {
    case "assistant":
    case "user": {
      const blocks = Array.isArray(m.message?.content) ? m.message.content : [{ type: "text", text: m.message?.content }];
      return blocks.map((b: any): CliEvent => {
        if (b?.type === "tool_use") return { kind: "log", line: `tool_use ${b.name} ${clip(JSON.stringify(b.input ?? {}))}` };
        if (b?.type === "tool_result") return { kind: "log", line: `tool_result${b.is_error ? " (error)" : ""} ${clip(blockText(b.content))}` };
        return { kind: "log", line: `${m.type}: ${clip(blockText(b?.text))}` };
      });
    }
    case "result": {
      const ok = m.is_error !== true && (m.subtype === undefined || m.subtype === "success");
      const denials: string[] = Array.isArray(m.permission_denials) ? m.permission_denials.map((d: any) => String(d?.tool_name ?? "?")) : [];
      const text = typeof m.result === "string" && m.result !== "" ? m.result : ok ? "" : String(m.subtype ?? "error");
      return [
        { kind: "log", line: `result ${m.subtype ?? ""} is_error=${m.is_error === true}${typeof m.terminal_reason === "string" ? ` terminal_reason=${m.terminal_reason}` : ""}${typeof m.num_turns === "number" ? ` turns=${m.num_turns}` : ""}${typeof m.total_cost_usd === "number" ? ` cost_usd=${m.total_cost_usd}` : ""}${denials.length ? ` denied=${denials.join(",")}` : ""}` },
        { kind: "turn_end", ok, text, denials },
      ];
    }
    default:
      return [{ kind: "log", line: `${m.type}${m.subtype ? `/${m.subtype}` : ""}` }];
  }
}

/** Claude Code as a child process of the runner (the `claude` command itself, not an SDK). */
export class ClaudeAdapter implements CliAdapter {
  readonly name = "claude";
  constructor(private readonly o: ClaudeOptions) {}

  spawn(): CliProcess {
    const [cmd, ...fixed] = this.o.command;
    const child = spawn(cmd, [...fixed, ...claudeArgs(this.o)], { cwd: this.o.cwd, env: this.o.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    const listeners: Array<(e: CliEvent) => void> = [];
    const emit = (e: CliEvent) => { for (const l of listeners) l(e); };
    const tail: string[] = [];
    createInterface({ input: child.stdout }).on("line", (l) => { if (l.trim()) for (const e of parseClaudeLine(l)) emit(e); });
    createInterface({ input: child.stderr }).on("line", (l) => { tail.push(l); if (tail.length > 20) tail.shift(); emit({ kind: "log", line: `cli stderr: ${clip(l)}` }); });
    child.stdin.on("error", () => { /* the exit is reported through `exit` */ });
    const exit = new Promise<CliExit>((resolve) => {
      child.once("error", (e) => { tail.push(e.message); resolve({ code: 127, signal: null, stderrTail: [...tail] }); });
      child.once("close", (code, signal) => resolve({ code, signal, stderrTail: [...tail] }));
    });
    return {
      onEvent: (cb) => { listeners.push(cb); },
      sendTurn: (text) => { child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n"); },
      kill: () => {
        child.kill("SIGTERM");
        const t = setTimeout(() => child.kill("SIGKILL"), this.o.killGraceMs ?? 5000);
        t.unref();
        void exit.then(() => clearTimeout(t));
      },
      exit,
    };
  }
}
