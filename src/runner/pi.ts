import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CliAdapter, CliEvent, CliExit, CliProcess } from "./adapter.js";

/** A model endpoint for pi, in the terms of pi's `models.json` (an OpenAI-compatible server, say). The key is only ever named, never held. */
export interface PiProvider {
  /** Provider id pi knows the model by (`--provider`). */
  name: string;
  baseUrl: string;
  /** pi's `api` field: `openai-completions`, `openai-responses`, `anthropic-messages`, ... */
  api: string;
  /** The environment variable the key is read from at request time (written as `$NAME`, pi's interpolation). */
  apiKeyEnv: string;
  /** A literal key for pi's `models.json`: with the key proxy it is the proxy's placeholder, never the real key. Takes the place of `apiKeyEnv`. */
  apiKey?: string;
  /** The model id sent to the server (`--model`). */
  model: string;
}

export interface PiOptions {
  /** The program and its fixed arguments, e.g. ["pi"]. The RPC flags are appended. */
  command: string[];
  provider: PiProvider;
  /** pi's agent directory (`PI_CODING_AGENT_DIR`): holds the generated `models.json`, so nothing of the user's own pi setup is read or changed. */
  agentDir: string;
  /** More arguments, put last. */
  extraArgs?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
}

/**
 * The `models.json` for one provider (https://pi.dev, docs/models.md and models-configuration.md of the installed pi 1.5.0:
 * `providers.<id>.{baseUrl,api,apiKey,models[].id}`; `apiKey` accepts `$NAME`, which pi resolves from the environment when it
 * sends a request, so the key is not in this file).
 */
export function piModelsJson(p: PiProvider): string {
  return JSON.stringify({ providers: { [p.name]: { baseUrl: p.baseUrl, api: p.api, apiKey: p.apiKey ?? `$${p.apiKeyEnv}`, models: [{ id: p.model }] } } }, null, 2) + "\n";
}

/**
 * The flags: RPC mode (`pi --mode rpc`, docs/rpc.md), no session file (the process itself keeps the session across turns), no
 * network at startup, no MCP, no extensions (nothing but pi's built-in read/bash/edit/write tools), the model by provider and id.
 */
export function piArgs(o: PiOptions): string[] {
  return ["--mode", "rpc", "--no-session", "--offline", "--no-mcp", "--no-extensions", "--provider", o.provider.name, "--model", o.provider.model, ...(o.extraArgs ?? [])];
}

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}... [${s.length - n} more characters]` : s);

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : JSON.stringify(b))).join("\n");
}

/** What a turn collects from the event stream until `agent_settled`. */
export interface PiTurn {
  /** The last assistant message of the turn (its `stopReason` and text decide the result). */
  last?: { stopReason: string; text: string; errorMessage?: string };
  input: number;
  output: number;
  cost: number;
  retryFailed?: string;
}

export const newPiTurn = (): PiTurn => ({ input: 0, output: 0, cost: 0 });

/**
 * One stdout record of `pi --mode rpc` as events; `turn` is updated in place. Shapes, checked against pi 1.5.0 on 2026-12-01
 * (3 real calls against an OpenAI-compatible endpoint, see also docs/rpc.md, rpc-commands.md and json.md of the pi install):
 * the answer to a command `{"id":"t1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}`
 * (`success:false` with `error` when the prompt is rejected), then the session events `agent_start`, `turn_start`,
 * `message_start`/`message_end` (`message.role` system | user | assistant | toolResult; an assistant message has
 * `content:[{type:"text",text}|{type:"toolCall",id,name,arguments}]`, `stopReason` stop | toolUse | length | error | aborted,
 * `errorMessage` when it is an error, and `usage:{input,output,cost:{total}}`), `message_update` (deltas, ignored),
 * `tool_execution_start {toolName,args}`, `tool_execution_end {toolName,result:{content},isError}`, `turn_end`, `agent_end`,
 * and finally `agent_settled {aborted}`: the end of the prompt, after any retry (`auto_retry_start`/`auto_retry_end`).
 * A provider error (a bad key: 401) arrives as an assistant message with `stopReason:"error"`, not as a `response`.
 */
export function parsePiRecord(m: any, turn: PiTurn): CliEvent[] {
  if (typeof m !== "object" || m === null) return [{ kind: "log", line: `cli stdout: ${clip(JSON.stringify(m))}` }];
  switch (m.type) {
    case "response":
      // Acceptance of a command. Only a refusal matters; the turn's end is `agent_settled`.
      if (m.success === false) return [{ kind: "log", line: `response ${m.command ?? ""} failed: ${clip(String(m.error ?? ""))}` }, { kind: "turn_end", ok: false, text: String(m.error ?? `${m.command} refused`), denials: [] }];
      return [];
    case "message_end": {
      const msg = m.message;
      if (msg?.role === "assistant") {
        const text = (Array.isArray(msg.content) ? msg.content : []).filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("");
        turn.last = { stopReason: String(msg.stopReason ?? ""), text, ...(msg.errorMessage ? { errorMessage: String(msg.errorMessage) } : {}) };
        turn.input += Number(msg.usage?.input) || 0;
        turn.output += Number(msg.usage?.output) || 0;
        turn.cost += Number(msg.usage?.cost?.total) || 0;
        return text ? [{ kind: "log", line: `assistant: ${clip(text)}` }] : msg.errorMessage ? [{ kind: "log", line: `assistant error: ${clip(String(msg.errorMessage))}` }] : [];
      }
      return [];
    }
    case "tool_execution_start":
      return [{ kind: "log", line: `tool_use ${m.toolName} ${clip(JSON.stringify(m.args ?? {}))}` }];
    case "tool_execution_end":
      return [{ kind: "log", line: `tool_result${m.isError ? " (error)" : ""} ${clip(blockText(m.result?.content))}` }];
    case "auto_retry_start":
      return [{ kind: "log", line: `retry ${m.attempt}/${m.maxAttempts} in ${m.delayMs} ms: ${clip(String(m.errorMessage ?? ""))}` }];
    case "auto_retry_end":
      if (m.success === false) turn.retryFailed = String(m.finalError ?? "retries exhausted");
      return [{ kind: "log", line: `retry ended success=${m.success === true}${m.finalError ? ` ${clip(String(m.finalError))}` : ""}` }];
    case "extension_error":
      return [{ kind: "log", line: `extension_error ${clip(String(m.error ?? ""))}` }];
    case "agent_settled": {
      const l = turn.last;
      const aborted = m.aborted === true || l?.stopReason === "aborted";
      const failed = l?.stopReason === "error" || turn.retryFailed !== undefined;
      const ok = !aborted && !failed && l !== undefined;
      const text = ok ? l!.text : aborted ? "aborted" : l?.errorMessage ?? turn.retryFailed ?? "the turn produced no answer";
      const line = `result stop=${l?.stopReason ?? "none"} ok=${ok} tokens_in=${turn.input} tokens_out=${turn.output}${turn.cost ? ` cost_usd=${turn.cost}` : ""}`;
      const done: CliEvent[] = [{ kind: "log", line }, { kind: "turn_end", ok, text, denials: [] }];
      Object.assign(turn, newPiTurn(), { last: undefined, retryFailed: undefined });
      return done;
    }
    default:
      return [];
  }
}

/** pi as a child process of the runner (`pi --mode rpc`), one process and one session for all turns. */
export class PiAdapter implements CliAdapter {
  readonly name = "pi";
  constructor(private readonly o: PiOptions) {}

  spawn(): CliProcess {
    const [cmd, ...fixed] = this.o.command;
    mkdirSync(this.o.agentDir, { recursive: true, mode: 0o700 });
    // With pi's own auth the provider is one of its configured ones, and a models.json here would replace that entry.
    if (!(this.o.provider as any).selfAuth) writeFileSync(join(this.o.agentDir, "models.json"), piModelsJson(this.o.provider), { mode: 0o600 });
    const child = spawn(cmd, [...fixed, ...piArgs(this.o)], {
      cwd: this.o.cwd, env: { ...(this.o.env ?? process.env), PI_CODING_AGENT_DIR: this.o.agentDir }, stdio: ["pipe", "pipe", "pipe"],
    });
    const listeners: Array<(e: CliEvent) => void> = [];
    const emit = (e: CliEvent) => { for (const l of listeners) l(e); };
    const tail: string[] = [];
    const turn = newPiTurn();
    const onLine = (l: string) => {
      if (!l.trim()) return;
      let m: unknown;
      try { m = JSON.parse(l); } catch { emit({ kind: "log", line: `cli stdout: ${clip(l)}` }); return; }
      for (const e of parsePiRecord(m, turn)) emit(e);
    };
    // Strict JSONL: split on LF only (readline also splits on U+2028/U+2029, which are valid inside JSON strings: docs/rpc.md).
    const dec = new StringDecoder("utf8");
    let buf = "";
    child.stdout.on("data", (b: Buffer) => {
      buf += dec.write(b);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) { onLine(buf.slice(0, i).replace(/\r$/, "")); buf = buf.slice(i + 1); }
    });
    child.stdout.on("end", () => { buf += dec.end(); if (buf) onLine(buf.replace(/\r$/, "")); buf = ""; });
    let err = "";
    child.stderr.on("data", (b: Buffer) => {
      err += b.toString("utf8");
      for (let i = err.indexOf("\n"); i >= 0; i = err.indexOf("\n")) {
        const l = err.slice(0, i); err = err.slice(i + 1);
        tail.push(l); if (tail.length > 20) tail.shift();
        emit({ kind: "log", line: `cli stderr: ${clip(l)}` });
      }
    });
    child.stdin.on("error", () => { /* the exit is reported through `exit` */ });
    const exit = new Promise<CliExit>((resolve) => {
      child.once("error", (e) => { tail.push(e.message); resolve({ code: 127, signal: null, stderrTail: [...tail] }); });
      child.once("close", (code, signal) => { if (err) tail.push(err); resolve({ code, signal, stderrTail: [...tail] }); });
    });
    let n = 0;
    return {
      onEvent: (cb) => { listeners.push(cb); },
      sendTurn: (text) => { child.stdin.write(JSON.stringify({ id: `t${++n}`, type: "prompt", message: text }) + "\n"); },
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
