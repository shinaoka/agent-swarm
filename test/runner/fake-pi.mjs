// A stand-in for `pi --mode rpc`: one JSON command per stdin line, JSON lines out. The record shapes are those of pi 1.5.0
// (checked against the real program with an OpenAI-compatible endpoint, see src/runner/pi.ts); extra fields it prints are kept.
// The prompt's text picks the behaviour.
import { createInterface } from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const usage = (i, o) => ({ input: i, output: o, cacheRead: 0, cacheWrite: 0, totalTokens: i + o, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const base = { api: "openai-completions", provider: "fake", model: "fake-model", timestamp: 1796127980000 };
const assistant = (content, extra = {}) => ({ role: "assistant", content, ...base, usage: usage(10, 3), stopReason: "stop", ...extra });
let n = 0;

createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  if (cmd.type !== "prompt") return out({ id: cmd.id, type: "response", command: cmd.type, success: false, error: `unknown command ${cmd.type}` });
  const text = cmd.message;
  n++;
  if (text.includes("REJECT")) return out({ id: cmd.id, type: "response", command: "prompt", success: false, error: "Agent is already processing" });
  out({ id: cmd.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } });
  out({ type: "agent_start" });
  out({ type: "turn_start" });
  out({ type: "message_start", message: { role: "system", content: "", sections: { preamble: "You are a coding assistant" } } });
  out({ type: "message_end", message: { role: "system", content: "", sections: { preamble: "You are a coding assistant" } } });
  out({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: base.timestamp } });
  out({ type: "message_end", message: { role: "user", content: [{ type: "text", text }], timestamp: base.timestamp } });
  // a tool round first, as the model would
  const call = { type: "toolCall", id: `call_${n}`, name: "bash", arguments: { command: "echo hi" } };
  out({ type: "message_start", message: assistant([call], { stopReason: "pending", usage: usage(0, 0) }) });
  out({ type: "message_end", message: assistant([call], { stopReason: "toolUse", usage: usage(147, 42) }) });
  out({ type: "tool_execution_start", toolCallId: `call_${n}`, toolName: "bash", args: call.arguments });
  out({ type: "tool_execution_update", toolCallId: `call_${n}`, toolName: "bash", args: call.arguments, partialResult: { content: [] } });
  out({ type: "tool_execution_end", toolCallId: `call_${n}`, toolName: "bash", result: { content: [{ type: "text", text: "hi\n" }] }, isError: false, durationMs: 7 });
  out({ type: "message_end", message: { role: "toolResult", toolCallId: `call_${n}`, toolName: "bash", content: [{ type: "text", text: "hi\n" }], isError: false, timestamp: base.timestamp } });
  out({ type: "turn_end", message: assistant([call], { stopReason: "toolUse" }), toolResults: [] });
  out({ type: "turn_start" });
  if (text.includes("CRASH")) { process.stderr.write("boom line 1\nboom line 2\n"); process.exit(3); }
  if (text.includes("HANG")) return;
  if (text.includes("QUIT")) process.exit(0);
  const settle = (aborted = false) => { out({ type: "agent_end", messages: [], willRetry: false }); out({ type: "agent_settled", aborted }); };
  const answer = (t, extra = {}) => {
    const m = assistant([{ type: "text", text: t }], extra);
    out({ type: "message_start", message: { ...m, content: [], stopReason: "pending", usage: usage(0, 0) } });
    out({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: t } });
    out({ type: "message_end", message: m });
    out({ type: "turn_end", message: m, toolResults: [] });
  };
  if (text.includes("ERR")) {
    const m = assistant([], { stopReason: "error", errorMessage: '401: {"message":"Unauthorized"}', usage: usage(0, 0) });
    out({ type: "message_start", message: m });
    out({ type: "message_end", message: m });
    out({ type: "turn_end", message: m, toolResults: [] });
    return settle();
  }
  if (text.includes("RETRY")) {
    const m = assistant([], { stopReason: "error", errorMessage: "529 overloaded", usage: usage(0, 0) });
    out({ type: "message_end", message: m });
    out({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 5, errorMessage: "529 overloaded" });
    out({ type: "agent_end", messages: [], willRetry: true });
    out({ type: "auto_retry_end", success: true, attempt: 2 });
    answer(`recovered ${n}`);
    return settle();
  }
  if (text.includes("GIVEUP")) {
    const m = assistant([], { stopReason: "error", errorMessage: "529 overloaded", usage: usage(0, 0) });
    out({ type: "message_end", message: m });
    out({ type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" });
    return settle();
  }
  if (text.includes("ABORT")) return settle(true);
  if (text.includes("LONG")) { answer("line of text\n".repeat(40)); return settle(); }
  if (text.includes("SEPARATOR")) { answer(`before after ${n}`); return settle(); }
  if (text.includes("ENV")) { answer(`dir=${process.env.PI_CODING_AGENT_DIR} args=${process.argv.slice(2).join(" ")}`); return settle(); }
  const reply = () => { answer(`done ${n}: ${text}`); settle(); };
  if (text.includes("SLOW")) return void setTimeout(reply, 60);
  reply();
});
