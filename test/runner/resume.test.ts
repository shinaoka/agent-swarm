import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeAdapter } from "../../src/runner/claude.js";
import type { RunnerConfig } from "../../src/runner/config.js";
import { Runner } from "../../src/runner/runner.js";
import { FakeHomeserver } from "../channel/fake-homeserver.js";

const ROOM = "!room:test", SLOT = "@w1:test", LEAD = "@lead:test", SUPER = "@super:test", ROOT = "$root";
const FAKE = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));

let hs: FakeHomeserver;
let ac: AbortController;
let code: Promise<number> | undefined;
let cwd: string;

function cfg(over: Partial<RunnerConfig> = {}): RunnerConfig {
  return { homeserver: hs.url, userId: SLOT, accessToken: "tok", roomId: ROOM, threadRoot: ROOT, lead: LEAD, allowedSenders: [LEAD, SUPER], wakeBudget: { max: 3, windowSeconds: 600 }, ...over };
}
const until = async (f: () => boolean) => { for (let i = 0; i < 800 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); };
const resumePath = (stateDir: string) => join(stateDir, `resume-${createHash("sha256").update(resolve(process.cwd())).digest("hex").slice(0, 12)}-${ROOT}.json`);

beforeEach(async () => {
  hs = new FakeHomeserver(ROOM, "tok"); await hs.start(); ac = new AbortController();
  cwd = mkdtempSync(join(tmpdir(), "runner-resume-"));
  mkdirSync(join(cwd, ".agent"), { recursive: true });
  writeFileSync(join(cwd, ".agent", "state"), "running");
  process.chdir(cwd);
});
afterEach(async () => { ac.abort(); if (code) await code; await hs.stop(); process.chdir(fileURLToPath(new URL("../..", import.meta.url))); });

describe("a respawned worker resumes its brief instead of idling out (#161)", () => {
  it("replays the saved brief when the previous process died in a turn", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "runner-state-"));
    writeFileSync(resumePath(stateDir), JSON.stringify({ text: "[message from @lead:test, event $b1]\ncontinue the tenferro work in branch audit-isa", at: "2026-12-15T06:02:00Z" }));
    const adapter = new ClaudeAdapter({ command: [process.execPath, FAKE], killGraceMs: 200 });
    code = new Runner(cfg(), { adapter, stateDir, pollTimeoutMs: 2000, retryMs: 5, maxRetryMs: 20 }).run(ac.signal);
    await until(() => hs.sent.length > 0);
    expect(hs.sent.map((c) => c.body).join("\n")).toContain("continue the tenferro work in branch audit-isa");
    expect(hs.sent.map((c) => c.body).join("\n")).toContain("host restarted");
  });

  it("tells the lead when the brief was not kept, instead of releasing the slot as idle", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "runner-state-"));
    const adapter = new ClaudeAdapter({ command: [process.execPath, FAKE], killGraceMs: 200 });
    code = new Runner(cfg(), { adapter, stateDir, pollTimeoutMs: 2000, retryMs: 5, maxRetryMs: 20 }).run(ac.signal);
    await until(() => hs.sent.length > 0);
    const post = hs.sent[0];
    expect(String(post.body)).toContain("not saved");
    expect(post["m.mentions"].user_ids).toContain(LEAD);
  });
});
