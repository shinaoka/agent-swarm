// A stand-in for `claude -p --input-format stream-json --output-format stream-json --verbose`: one JSON user message per
// stdin line, JSON lines out, one `result` per turn. The prompt's text picks the behaviour.
import { createInterface } from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const sid = "fake-session";
out({ type: "system", subtype: "init", session_id: sid, tools: [] });
let n = 0;
const result = (text, extra = {}) => out({ type: "result", subtype: "success", is_error: false, result: text, session_id: sid, permission_denials: [], ...extra });

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  const text = typeof msg.message.content === "string" ? msg.message.content : msg.message.content.map((b) => b.text).join("");
  n++;
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: `t${n}`, name: "Read", input: { file_path: "a.txt" } }] }, session_id: sid });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "file text" }] }, session_id: sid });
  if (text.includes("CRASH")) { process.stderr.write("boom line 1\nboom line 2\n"); process.exit(3); }
  if (text.includes("HANG")) return;
  if (text.includes("QUIT")) process.exit(0);
  if (text.includes("DENY")) return result("I could not run it.", { permission_denials: [{ tool_name: "Bash", tool_use_id: `t${n}`, tool_input: {} }] });
  if (text.includes("ERR")) return result("", { subtype: "error_during_execution", is_error: true });
  if (text.includes("LONG")) return result(("line of text\n").repeat(40));
  if (text.includes("SLOW")) return void setTimeout(() => result(`done ${n}: ${text}`), 60);
  result(`done ${n}: ${text}`);
});
