import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { executeRun, InboundItem } from "../src/run.js";
import { Inbox } from "../src/util.js";
import { Type, streamSimple } from "@mariozechner/pi-ai";
import { faux, tmp } from "./helpers.js";

const counter = () => {
  const seen: string[] = [];
  const tool = (name: string) => ({ name, label: name, description: name, parameters: Type.Object({}), execute: async () => { seen.push(name); return { content: [{ type: "text" as const, text: "ok " + name }], details: {} }; } });
  return { seen, tools: [tool("matrix_send"), tool("gh"), tool("memory_search")] };
};

function opts(f: ReturnType<typeof faux>, extra: any = {}) {
  const c = counter();
  const inbox = new Inbox<InboundItem>();
  let acked = false;
  const tools = c.tools.map((t) => (t.name === "matrix_send" ? { ...t, execute: async (i: string, p: any) => { acked = true; return t.execute(); } } : t));
  return {
    c, inbox, o: {
      id: "r1", model: f.reg.getModel(), systemPrompt: "s", tools, context: "ctx", first: [{ kind: "owner", text: "hi", eventId: "$1" }] as InboundItem[],
      inbox, idleMs: 0, budget: { toolCalls: 3, toolMs: 60_000 }, requireAck: true, acked: () => acked, handoverFraction: 0.5,
      transcriptPath: join(tmp(), "runs", "r1.jsonl"), ...extra,
    },
  };
}

describe("a run", () => {
  it("blocks every tool but matrix_send until the owner is acknowledged", async () => {
    const f = faux();
    const { c, o } = opts(f);
    f.reg.setResponses([f.call("gh", {}), f.call("matrix_send", {}), f.call("gh", {}), f.say("done")]);
    const out = await executeRun(o);
    expect(c.seen).toEqual(["matrix_send", "gh"]); // the first gh call was refused
    expect(out.status).toBe("idle");
    expect(out.finalText).toBe("done");
    expect(existsSync(o.transcriptPath)).toBe(true);
    f.reg.unregister();
  });

  it("stops tool calls past the budget, except the ones that let it answer", async () => {
    const f = faux();
    const { c, o } = opts(f, { requireAck: false });
    f.reg.setResponses([f.call("gh", {}), f.call("gh", {}), f.call("gh", {}), f.call("gh", {}), f.call("matrix_send", {}), f.say("answered")]);
    await executeRun(o);
    expect(c.seen).toEqual(["gh", "gh", "gh", "matrix_send"]);
    f.reg.unregister();
  });

  it("takes new messages between steps, and marks messages handled once answered", async () => {
    const f = faux();
    const { c, o, inbox } = opts(f, { requireAck: false });
    const handled: string[][] = [];
    o.onHandled = (items: InboundItem[]) => handled.push(items.map((i) => i.eventId!));
    let sawSecond = false;
    f.reg.setResponses([
      (ctx: any) => { inbox.push({ kind: "owner", text: "second", eventId: "$2" }); return f.call("gh", {}); },
      (ctx: any) => { sawSecond = JSON.stringify(ctx.messages).includes("second"); return f.say("both"); },
    ]);
    await executeRun(o);
    expect(sawSecond).toBe(true);
    expect(handled.flat()).toEqual(["$1", "$2"]);
    expect(c.seen).toEqual(["gh"]);
    f.reg.unregister();
  });

  it("will not end while an instruction has no task: it is told once more", async () => {
    const f = faux();
    let open = ["$1"];
    const { o } = opts(f, { requireAck: false, untasked: () => open });
    let nudged = false;
    f.reg.setResponses([
      f.say("ok"),
      (ctx: any) => { nudged = JSON.stringify(ctx.messages).includes("no task yet: $1"); open = []; return f.say("recorded"); },
    ]);
    const out = await executeRun(o);
    expect(nudged).toBe(true);
    expect(out.finalText).toBe("recorded");
    f.reg.unregister();
  });

  it("hands over when the context is large: asks for a summary, then ends", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false, handoverFraction: 0.0000001 });
    let asked = false;
    f.reg.setResponses([f.say("answer"), (ctx: any) => { asked = JSON.stringify(ctx.messages).includes("thread_summary"); return f.say("summary written"); }]);
    const out = await executeRun(o);
    expect(asked).toBe(true);
    expect(out.status).toBe("handover");
    f.reg.unregister();
  });

  it("waits for the thread after answering and ends after the idle time", async () => {
    const f = faux();
    const { o, inbox } = opts(f, { requireAck: false, idleMs: 60 });
    f.reg.setResponses([f.say("first answer"), f.say("answer to the late message")]);
    const t0 = Date.now();
    setTimeout(() => inbox.push({ kind: "owner", text: "late", eventId: "$9" }), 10);
    const out = await executeRun(o);
    expect(out.finalText).toBe("answer to the late message");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(60);
    f.reg.unregister();
  });

  it("stops a model that keeps calling a blocked tool at the turn cap, and never runs past the budget", async () => {
    const f = faux();
    const { c, o } = opts(f, { requireAck: false, maxTurns: 6 });
    let asked = 0;
    f.reg.setResponses(Array.from({ length: 50 }, () => () => { asked++; return f.call("gh", {}); }));
    const out = await executeRun(o);
    expect(out.status).toBe("limit");
    expect(out.limit).toContain("6 turns");
    expect(asked).toBe(6);
    expect(c.seen).toEqual(["gh", "gh", "gh"]); // the budget is 3; the other calls were blocked
    f.reg.unregister();
  });

  it("counts blocked calls, but still lets the run answer", async () => {
    const f = faux();
    const { c, o } = opts(f, { requireAck: true, maxTurns: 40 });
    f.reg.setResponses([...Array.from({ length: 12 }, () => f.call("gh", {})), f.call("matrix_send", {}), f.say("answered")]);
    const out = await executeRun(o);
    expect(c.seen).toEqual(["matrix_send"]);
    expect(out.finalText).toBe("answered");
    f.reg.unregister();
  });

  it("reports each assistant message's cost and stops when told to halt", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false });
    let halted = false;
    o.halt = () => (halted ? "ceiling" : undefined);
    f.reg.setResponses([() => { halted = true; return f.call("gh", {}); }, f.say("never asked")]);
    const out = await executeRun(o);
    expect(out.status).toBe("limit");
    expect(out.limit).toBe("ceiling");
    f.reg.unregister();
  });

  it("turns a tool that hangs into a tool failure, and the run goes on", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false, toolTimeoutMs: 50 });
    let aborted = false;
    o.tools = o.tools.map((t: any) => (t.name === "gh" ? { ...t, execute: (_i: string, _p: any, signal?: AbortSignal) => new Promise(() => { signal?.addEventListener("abort", () => { aborted = true; }); }) } : t));
    f.reg.setResponses([f.call("gh", {}), f.say("recovered")]);
    const out = await executeRun(o);
    expect(out.tools).toEqual([{ name: "gh", ok: false }]);
    expect(out.finalText).toBe("recovered");
    expect(aborted).toBe(true);
    f.reg.unregister();
  });
});


describe("the thinking level reaches the transport (#213)", () => {
  it("passes reasoning (pi-ai's thinking level) when reasoningEffort is configured", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false, reasoningEffort: "low" });
    const seen: any[] = [];
    f.reg.setResponses([f.say("done")]);
    const out = await executeRun({ ...o, streamFn: (model: any, context: any, options: any) => { seen.push(options); return streamSimple(model, context, options); } });
    expect(out.status).toBe("idle");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].reasoning).toBe("low");
    expect(seen[0].reasoningEffort).toBe("low");
    f.reg.unregister();
  });
});

describe("a conversation id reaches the transport (#Command Code session header)", () => {
  it("puts the session id into the request body as prompt_cache_key only when asked (#308)", async () => {
    for (const bodyCacheKey of [true, false]) {
      const f = faux();
      const { o } = opts(f, { requireAck: false, sessionId: "agent-key-1", ...(bodyCacheKey ? { bodyCacheKey } : {}) });
      const seen: any[] = [];
      f.reg.setResponses([f.say("done")]);
      await executeRun({ ...o, streamFn: (model: any, context: any, options: any) => { seen.push(options); return streamSimple(model, context, options); } });
      expect(seen[0].sessionId).toBe("agent-key-1");
      if (bodyCacheKey) expect(await seen[0].onPayload({ model: "m", messages: [] })).toEqual({ model: "m", messages: [], prompt_cache_key: "agent-key-1" });
      else expect(seen[0].onPayload).toBeUndefined();
      f.reg.unregister();
    }
  });
  it("passes sessionId and the configured session header on every request", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false, sessionId: "$thread-1", sessionHeader: "CommandCode-Session-Id" });
    const seen: any[] = [];
    f.reg.setResponses([f.say("done")]);
    await executeRun({ ...o, streamFn: (model: any, context: any, options: any) => { seen.push(options); return streamSimple(model, context, options); } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].sessionId).toBe("$thread-1");
    expect(seen[0].headers).toEqual({ "CommandCode-Session-Id": "$thread-1" });
    f.reg.unregister();
  });
});

describe("the cost of a message is the answering provider's (#307)", () => {
  it("passes the provider and model to costOf and adds its price", async () => {
    const f = faux();
    const seen: Array<[string | undefined, string | undefined]> = [];
    const { o } = opts(f, { requireAck: false, costOf: (_u: any, _at: number, p?: string, m?: string) => { seen.push([p, m]); return 0.25; } });
    f.reg.setResponses([f.say("done")]);
    const out = await executeRun(o);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0][0]).toBe("faux"); // the provider that answered, not models.custom
    expect(seen[0][1]).toBe("m");
    expect(out.cost).toBeCloseTo(0.25 * out.usage.calls);
    f.reg.unregister();
  });
});

describe("the cache numbers of each call are logged (#308)", () => {
  it("writes session key, cached and new tokens, the previous context size and the response id per call", async () => {
    const f = faux();
    const recs: any[] = [];
    const { o } = opts(f, { requireAck: false, sessionId: "agent-key-1", cacheLog: (r: any) => recs.push(r) });
    f.reg.setResponses([f.call("gh", {}), f.say("done"), f.say("done")]);
    const out = await executeRun(o);
    expect(recs.length).toBe(out.usage.calls);
    expect(recs[0].sessionId).toBe("agent-key-1");
    expect(recs[0].provider).toBe("faux");
    expect(typeof recs[0].cacheRead).toBe("number");
    expect(recs[0].prevContext).toBe(0);
    if (recs.length > 1) expect(recs[1].prevContext).toBe(recs[0].input + recs[0].cacheRead + recs[0].cacheWrite);
    f.reg.unregister();
  });
});

describe("a continuing session (#309)", () => {
  it("starts from the stored history and returns the whole history after the run", async () => {
    const f = faux();
    const history: any[] = [{ role: "user", content: "# Earlier session\n\nwe did A", timestamp: 1 }];
    const { o } = opts(f, { requireAck: false, history });
    f.reg.setResponses([f.say("done")]);
    const out = await executeRun(o);
    expect(out.status).toBe("idle");
    expect(out.messages).toBeDefined();
    expect(out.messages![0]).toEqual(history[0]);
    expect(out.messages!.some((m: any) => m.role === "assistant")).toBe(true);
    f.reg.unregister();
  });

  it("continues in place after the turn cap when continueAfterLimit is set", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false, maxTurns: 1 });
    f.reg.setResponses([f.say("first"), f.say("second")]);
    const one = await executeRun({ ...o, transcriptPath: join(tmp(), "runs", "c1.jsonl") });
    expect(one.usage.calls).toBe(1);
    expect(one.status).toBe("limit");
    const f2 = faux();
    const { o: o2 } = opts(f2, { requireAck: false, maxTurns: 1, continueAfterLimit: 1 });
    f2.reg.setResponses([f2.say("first"), f2.say("second")]);
    const two = await executeRun({ ...o2, transcriptPath: join(tmp(), "runs", "c2.jsonl") });
    expect(two.usage.calls).toBe(2); // the second segment ran after the cap
    expect(two.messages!.some((m: any) => typeof m.content === "string" && m.content.includes("continue from where you stopped"))).toBe(true);
    f.reg.unregister(); f2.reg.unregister();
  });
});

describe("the run transcript records the wake kinds (#308 daily report)", () => {
  it("writes a wake header with the kinds of the first items", async () => {
    const f = faux();
    const { o } = opts(f, { requireAck: false });
    f.reg.setResponses([f.say("done")]);
    await executeRun(o);
    const lines = readFileSync(o.transcriptPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(lines.some((l: any) => l.header === "wake: owner")).toBe(true);
    f.reg.unregister();
  });
});
