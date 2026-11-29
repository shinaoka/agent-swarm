import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DispatchAudit } from "../src/dispatcher/audit.js";
import { DispatcherClient, DispatcherRefused } from "../src/dispatcher/client.js";
import { parseDispatch } from "../src/dispatcher/config.js";
import { Dispatcher } from "../src/dispatcher/dispatcher.js";
import { declareProcess, resetProcessRole } from "../src/dispatcher/process.js";
import { callerSecretPath, DispatcherServer } from "../src/dispatcher/server.js";
import { Approvals, WorkerBook } from "../src/dispatcher/state.js";
import { workerTools } from "../src/tools/index.js";
import { readJsonl } from "../src/util.js";
import { FakeAgentd, FakeOwner } from "./dispatcher-fakes.js";
import { DISPATCH_BASE, tmp } from "./helpers.js";

const TWO_CALLERS = DISPATCH_BASE + `
[caller.other]
may_start = ["claude"]
cwd_under = "~/work/other/"
`;
let server: DispatcherServer, dir: string, owner: FakeOwner, agentd: FakeAgentd, approvals: Approvals;
const lines = () => readJsonl<any>(join(dir, "dispatch.jsonl"));

beforeEach(async () => {
  resetProcessRole();
  declareProcess("dispatcher");
  dir = tmp();
  owner = new FakeOwner();
  agentd = new FakeAgentd();
  approvals = new Approvals(dir);
  const cfg = parseDispatch(TWO_CALLERS, { home: "/home/o" });
  const d = new Dispatcher({ cfg, owner, agentd, book: new WorkerBook(dir), approvals, home: "/home/o" });
  server = new DispatcherServer({ dir, callers: Object.keys(cfg.callers), handler: d.handle, audit: new DispatchAudit(join(dir, "dispatch.jsonl")) });
  await server.start();
  // from here on this test plays the superagent's process
});
afterEach(() => server.stop());

const tool = (c: DispatcherClient, name: string) => workerTools(c).find((t) => t.name === name)!;
const run = (c: DispatcherClient, name: string, args: object) => tool(c, name).execute("id", args as any);

describe("worker_* tools call the dispatcher", () => {
  it("spawn, list, tail, send and kill go through, and the Koushi profile exists exactly while the agent does", async () => {
    const c = new DispatcherClient({ dir });
    const r = await run(c, "worker_spawn", { kind: "claude", name: "w1" });
    expect((r.content[0] as any).text).toMatch(/started worker w1 .*slot @w1:x/);
    expect(owner.profiles.size).toBe(1);
    expect((await run(c, "worker_list", {})).content[0]).toMatchObject({ text: expect.stringMatching(/^w1\tclaude\trunning\tevo\t/) });
    expect((await run(c, "worker_tail", { name: "w1" })).content[0]).toMatchObject({ text: "screen of w1" });
    await run(c, "worker_send", { name: "w1", text: "yes" });
    expect(agentd.sent).toEqual([["w1", "yes"]]);
    await run(c, "worker_kill", { name: "w1" });
    expect(owner.profiles.size).toBe(0);
    expect(agentd.running.size).toBe(0);
  });

  it("a refusal is the tool's error, with the dispatcher's reason", async () => {
    const c = new DispatcherClient({ dir });
    await run(c, "worker_spawn", { kind: "claude", name: "a" });
    await run(c, "worker_spawn", { kind: "claude", name: "b" });
    const e = await run(c, "worker_spawn", { kind: "claude", name: "c" }).catch((x) => x);
    expect(e).toBeInstanceOf(DispatcherRefused);
    expect(e.reason).toBe("concurrency_limit");
    expect(e.message).toMatch(/dispatcher refused worker_spawn \[concurrency_limit\].*limit is 2/);
    const o = await run(c, "worker_spawn", { kind: "advisor", name: "k" }).catch((x) => x);
    expect(o.message).toMatch(/\[needs_owner\].*approval token/);
    const k = await run(c, "worker_spawn", { kind: "claude", name: "d", cwd: "/etc" }).catch((x) => x);
    expect(k.reason).toBe("cwd_outside");
  });

  it("dispatch.jsonl has one line per request, refusals too, and no secret or token", async () => {
    const c = new DispatcherClient({ dir });
    const token = approvals.issue("advisor", "koushi");
    await run(c, "worker_spawn", { kind: "advisor", name: "koushi" }).catch(() => {});
    await run(c, "worker_spawn", { kind: "advisor", name: "koushi", approval: token });
    await run(c, "worker_spawn", { kind: "claude", name: "x", cwd: "/etc" }).catch(() => {});
    await run(c, "worker_send", { name: "koushi", text: "api key is sk-123" });
    await run(c, "worker_list", {});
    await new DispatcherClient({ dir, secret: "guess" }).list().catch(() => {});
    expect(lines().map((l) => [l.caller, l.request, l.outcome, l.reason])).toEqual([
      ["superagent", "worker_spawn", "refused", "needs_owner"],
      ["superagent", "worker_spawn", "granted", "ok"],
      ["superagent", "worker_spawn", "refused", "cwd_outside"],
      ["superagent", "worker_send", "granted", "ok"],
      ["superagent", "worker_list", "granted", "ok"],
      ["superagent", "hello", "refused", "bad_credential"],
    ]);
    const raw = readFileSync(join(dir, "dispatch.jsonl"), "utf8");
    for (const s of [token, "sk-123", "guess", readFileSync(callerSecretPath(dir, "superagent"), "utf8").trim(), readFileSync(callerSecretPath(dir, "other"), "utf8").trim()]) expect(raw).not.toContain(s);
  });
});

describe("who the superagent's process can be", () => {
  it("cannot open the socket as a caller whose secret it does not hold", async () => {
    const own = readFileSync(callerSecretPath(dir, "superagent"), "utf8").trim();
    const asOther = new DispatcherClient({ dir, caller: "other", secret: own });
    const e = await asOther.spawn({ kind: "claude", name: "x" }).catch((x) => x);
    expect(e).toBeInstanceOf(DispatcherRefused);
    expect(e.reason).toBe("bad_credential");
    expect(agentd.starts).toEqual([]);
    expect(owner.creates).toEqual([]);
    // and not as nobody, with nothing
    expect((await new DispatcherClient({ dir, caller: "root", secret: own }).list().catch((x) => x)).reason).toBe("bad_credential");
  });

  it("a caller sees and touches only its own workers", async () => {
    await new DispatcherClient({ dir }).spawn({ kind: "claude", name: "mine" });
    const other = new DispatcherClient({ dir, caller: "other" });
    expect(await other.list()).toBe("no workers");
    expect((await other.kill({ name: "mine" }).catch((x) => x)).reason).toBe("not_your_worker");
  });

  it("its client module reaches neither the Koushi owner client nor agentd", () => {
    const src = readFileSync("src/dispatcher/client.ts", "utf8");
    expect(src).not.toMatch(/koushi-owner|agentd|dispatcher\.js|main\.js/);
  });

  it("the superagent's CLI loads the dispatcher's keys-holding code only under --dispatcher", () => {
    const cli = readFileSync("src/cli.ts", "utf8");
    expect(cli).not.toMatch(/^import .*(koushi-owner|dispatcher\/agentd|dispatcher\/main)/m);
    expect(cli).toMatch(/await import\("\.\/dispatcher\/main\.js"\)/);
  });
});
