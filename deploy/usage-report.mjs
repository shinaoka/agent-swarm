#!/usr/bin/env node
// What every agent call cost, from the transcripts the runs already write.
//
// Each `runs/*.jsonl` entry for an assistant message carries `usage: {input, output, cacheRead, cacheWrite, totalTokens,
// cost}` — one line per model call, measured by the provider, stored when the run ended. This script sums it the ways a
// person asks: per agent and day, per run, and per call (median and p90), so "where do the tokens go" is a read, not a guess.
//
//   node deploy/usage-report.mjs [--days 2] [--agent superagent] [--by day|run|call] [--memory ~/swarm/memory]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const days = Number(arg("days", "2"));
const only = arg("agent", "");
const by = arg("by", "day");
const root = arg("memory", join(homedir(), "swarm", "memory"));
const since = Date.now() - days * 86_400_000;

const q = (xs, p) => { if (!xs.length) return 0; const a = [...xs].sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(p * a.length))]; };
const agents = readdirSync(root).filter((d) => !only || d === only);

const rows = [];
for (const agent of agents) {
  let files = [];
  try { files = readdirSync(join(root, agent, "runs")); } catch { continue; }
  for (const f of files) {
    const path = join(root, agent, "runs", f);
    let st; try { st = statSync(path); } catch { continue; }
    if (st.mtimeMs < since) continue;
    const m = /run-(\d{4})(\d{2})(\d{2})\d{6}/.exec(f);
    const day = m ? `${m[1]}-${m[2]}-${m[3]}` : new Date(st.mtimeMs).toISOString().slice(0, 10);
    let calls = [], cost = 0, tools = 0;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.tool) tools++;
      const u = r.message?.usage;
      if (u && r.message?.role === "assistant") { calls.push(u); cost += u.cost?.total ?? 0; }
    }
    if (calls.length) rows.push({ agent, day, run: f, calls, cost, tools });
  }
}

const sum = (rs) => rs.reduce((a, r) => { a.calls += r.calls.length; a.input += r.calls.reduce((x, u) => x + (u.input ?? 0), 0); a.cacheRead += r.calls.reduce((x, u) => x + (u.cacheRead ?? 0), 0); a.output += r.calls.reduce((x, u) => x + (u.output ?? 0), 0); a.cost += r.cost; a.tools += r.tools; return a; }, { calls: 0, input: 0, cacheRead: 0, output: 0, cost: 0, tools: 0 });
const fmt = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}K` : String(n);
const line = (k, s, per) => `${k.padEnd(28)} calls ${String(s.calls).padStart(5)}  input ${fmt(s.input).padStart(6)}  cached ${fmt(s.cacheRead).padStart(6)}  output ${fmt(s.output).padStart(6)}  $${s.cost.toFixed(2).padStart(7)}${per ? `  per call: ${fmt(per.calls ? Math.round((s.input + s.cacheRead) / s.calls) : 0)} in` : ""}`;

if (by === "gh") {
  // #130: who called GitHub, from the framework's own call log (one line per call, plus a rate-limit probe a minute).
  const logPath = arg("gh-log", join(homedir(), ".local", "state", "agent-swarm", "shinaoka-projects", "gh-calls.jsonl"));
  let lines = [];
  try { lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { console.log(`no call log at ${logPath}`); process.exit(0); }
  const hours = new Map();
  for (const l of lines) {
    if (Date.parse(l.at) < since) continue;
    const hour = `${l.site === "quota" ? "quota" : l.agent}|${l.at.slice(0, 13)}`;
    const e = hours.get(hour) ?? { n: 0, fail: 0, site: new Map() };
    e.n++;
    if (String(l.status).startsWith("fail")) e.fail++;
    if (l.site !== "quota") e.site.set(l.site, (e.site.get(l.site) ?? 0) + 1);
    hours.set(hour, e);
  }
  for (const k of [...hours.keys()].sort()) {
    const [who, at] = k.split("|");
    const e = hours.get(k);
    const top = [...e.site].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([s, n]) => `${s} ${n}`).join(", ");
    console.log(`${at}Z ${who.padEnd(24)} calls ${String(e.n).padStart(5)}${e.fail ? ` (${e.fail} failed)` : ""}  ${top}`);
  }
} else if (by === "call") {
  const all = rows.flatMap((r) => r.calls.map((u) => u.input + (u.cacheRead ?? 0) + (u.output ?? 0)));
  console.log(`one model call: median ${fmt(q(all, 0.5))} tokens, p90 ${fmt(q(all, 0.9))}, max ${fmt(Math.max(...all))} (${all.length} calls in ${days} day(s))`);
} else if (by === "run") {
  const per = rows.map((r) => ({ run: `${r.agent}/${r.run}`, s: sum([r]) }));
  for (const r of per.sort((a, b) => b.s.calls - a.s.calls).slice(0, Number(arg("top", "20")))) console.log(line(r.run.slice(0, 28), r.s, r.s));
  console.log(line("all runs", sum(rows.map((r) => ({ ...r, calls: r.calls, cost: r.cost, tools: r.tools })))));
} else {
  const groups = new Map();
  for (const r of rows) { const k = `${r.agent} ${r.day}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
  for (const k of [...groups.keys()].sort()) { const g = groups.get(k); const s = sum(g); console.log(line(k, s, s)); }
  const s = sum(rows);
  console.log(line("total", s, s));
}
