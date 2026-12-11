// A stand-in for `claude -p --input-format stream-json --output-format stream-json --verbose`: one JSON user message per
// stdin line, JSON lines out, one `result` per turn. The prompt's text picks the behaviour.
import { createInterface } from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sid = "fake-session";
// The shapes are those of claude 2.1.x (checked against the real CLI, see src/runner/claude.ts), with the extra events it prints.
out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sid, tools: [], mcp_servers: [], model: "fake", permissionMode: "default", claude_code_version: "2.1.0", uuid: "u0" });
out({ type: "system", subtype: "commands_changed", commands: [], uuid: "u1", session_id: sid });
let n = 0;
const result = (text, extra = {}) => {
  out({ type: "rate_limit_event", rate_limit_info: { status: "allowed" }, uuid: `r${n}`, session_id: sid });
  out({ type: "result", subtype: "success", is_error: false, result: text, session_id: sid, num_turns: n, terminal_reason: "completed", stop_reason: "end_turn", total_cost_usd: 0, permission_denials: [], uuid: `res${n}`, ...extra });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const text = typeof msg.message.content === "string" ? msg.message.content : msg.message.content.map((b) => b.text).join("");
  n++;
  out({ type: "assistant", message: { model: "fake", id: `msg${n}`, type: "message", role: "assistant", stop_reason: null, content: [{ type: "tool_use", id: `t${n}`, name: "Read", input: { file_path: "a.txt" } }] }, parent_tool_use_id: null, session_id: sid, uuid: `a${n}` });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "file text" }] }, session_id: sid });
  if (text.includes("CRASH")) { process.stderr.write("boom line 1\nboom line 2\n"); process.exit(3); }
  if (text.includes("HANG")) return;
  if (text.includes("QUIT")) process.exit(0);
  if (text.includes("DENY")) return result("I could not run it.", { permission_denials: [{ tool_name: "Bash", tool_use_id: `t${n}`, tool_input: {} }] });
  if (text.includes("ERR")) return result("", { subtype: "error_during_execution", is_error: true });
  if (text.includes("LONG")) return result(("line of text\n").repeat(40));
  // A turn that hit its tool-call limit: the CLI reports it as a result with subtype error_max_turns.
  if (text.includes("MAXTURNS")) return result("", { subtype: "error_max_turns", is_error: false });
  if (text.includes("SLOW")) return void setTimeout(() => result(`done ${n}: ${text}`), 60);
  if (text.includes("PROGRESS")) {
    // progress lines for longer than the stall threshold, then a normal result: a healthy long turn
    let i = 0;
    const t = setInterval(() => {
      i++;
      process.stderr.write(`step tool done ${i}\n`);
      if (i >= 6) { clearInterval(t); result(`done ${n}: ${text}`); }
    }, 60);
    return;
  }
  result(`done ${n}: ${text}`);
});
