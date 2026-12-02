import type { faux } from "../test/helpers.js";

export const SERVER = "localhost";
export const OWNER = `@owner:${SERVER}`, SA = `@superagent:${SERVER}`, LEAD = `@lead-a:${SERVER}`;
export const SLOT1 = `@here-w1:${SERVER}`, SLOT2 = `@here-w2:${SERVER}`;

/** What the owner says in each scenario; the scripted model tells the scenarios apart by these words. */
export const ASK1 = "Please get the flaky test in org/repo fixed.";
export const ASK2 = "Please look into the crash in org/repo (CRASH).";
export const ASK4 = "retry the crashed job, please.";
export const DM3 = "what is the state of the flaky test?";
export const ASK5 = (n: string) => `Note ${n}: the retro is on Friday.`;
export const BRIEF1 = "Fix the flaky test in org/repo; answer with what you changed.";
export const BRIEF2 = "Investigate the crash in org/repo CRASH and say what you find.";
export const BRIEF4 = "Retry the crash investigation in org/repo; start from a clean checkout.";

type Faux = ReturnType<typeof faux>;

/**
 * The scripted model for the superagent and the lead: it reads what the run was woken with and answers the next step of that
 * script. `calls` records which script each run played (once per run, at its first step); an unscripted run throws, so a wake
 * that should not have happened shows as a failure.
 */
export function script(f: Faux, calls: string[]): void {
  const text = (m: any): string => (typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? "").join(""));
  f.reg.setResponses(Array.from({ length: 400 }, () => (ctx: any) => {
    const sys = String(ctx.systemPrompt);
    // The current message only: the run's context (the first user message) now carries the room's recent history, and a
    // scripted model that reads it would mistake yesterday's items for today's.
    // The context and the current items share one user message: the branches below are about the items, which follow
    // the last "# Now" line (the history above it is not this run's work).
    const lastUser = ctx.messages.filter((m: any) => m.role === "user").map(text).at(-1) ?? "";
    const users = lastUser.slice(Math.max(0, lastUser.lastIndexOf("# Now")));
    const results = ctx.messages.filter((m: any) => m.role === "toolResult");
    const at = results.length;
    const lastResult = at ? text(results[at - 1]) : "";
    const lead = sys.startsWith("You are a lead");
    const id = (re: RegExp) => re.exec(users)?.[1] ?? "?";
    let kind: string;
    let steps: any[];

    if (!lead && users.includes("Worker requests are waiting")) {
      // one request at a time in these scenarios; the slot follows the brief
      const brief = id(/brief: (.*)$/m);
      const slot = brief === BRIEF1 ? "here-w1" : "here-w2";
      kind = `sa-dispatch:${slot}`;
      steps = [
        f.call("worker_spawn", { kind: "claude", slot, lead: "a", repos: ["org/repo"], step: id(/, step (\S+) \(asked/), brief }),
        // a slot that held work is archived: the previous lead is told, in #sir, what the dispatcher reported
        () => {
          const spawned = text(results[0]);
          const l = /held unpushed work from job (\S+); moved to (\S+?)\. Found/.exec(spawned);
          const left = l ? [l[0], l[2], l[1]] : null;
          return left
            ? f.call("matrix_send", { room: "work", lead: "a", body: `Lead a: slot ${slot} held unpushed work of job ${left[2]}; it was moved to ${left[1]}. The ball for that work is with you.`, mentions: [LEAD], needs: "action" })
            : f.call("dispatch_answer", { id: id(/^- (\$\S+) \[priority/m), outcome: "started", worker: slot });
        },
        () => (/ATTENTION/.test(text(results[0])) ? f.call("dispatch_answer", { id: id(/^- (\$\S+) \[priority/m), outcome: "started", worker: slot }) : f.say("done")),
      ];
    } else if (!lead && users.includes(`[${LEAD}, event`)) {
      // a lead's report in its work room: the superagent checks it and tells the owner in #sir
      kind = "sa-check";
      steps = [f.call("task_query", { view: "leads" }), f.call("matrix_send", { room: "owner", body: "Lead a's report received and checked: the worker's answer and the step agree.", mentions: [OWNER] })];
    } else if (lead && users.includes("psst, lead")) {
      // a colleague in a room of two needs no mention: the lead hears it as data
      kind = "lead-a2a";
      steps = [f.call("matrix_send", { body: "Noted.", mentions: [] }), f.say("done")];
    } else if (!lead && users.includes("[owner, event") && users.includes("Note ")) {
      kind = "sa-note";
      const m = [...users.matchAll(/\[owner, event (\$\S+)\]\nNote (\w+):/g)].pop()!; // the item this run was woken with: the last one
      steps = [f.call("matrix_send", { room: "owner", body: `Noted: Note ${m[2]}.`, mentions: [] }), f.call("task_plan", { instruction: m[1], answered_only: true })];
    } else if (!lead && users.includes("[owner, event")) {
      const crash = users.includes("CRASH");
      kind = crash ? "sa-owner-crash" : "sa-owner";
      const n = crash ? 2 : 1;
      steps = [
        f.call("matrix_send", { room: "owner", body: crash ? "On it: lead a takes the crash." : "On it: lead a takes the flaky test.", mentions: [] }),
        f.call("task_plan", { instruction: id(/\[owner, event (\$\S+)\]/), title: crash ? "Look into the crash" : "Fix the flaky test", steps: [{ title: crash ? "Look into the crash in org/repo" : "Fix the flaky test in org/repo", owner: "lead:a", done_when: { type: "owner_confirms" } }] }),
        f.call("matrix_send", { room: "work", lead: "a", body: `Lead a: please take ${crash ? "the crash CRASH" : "the flaky test"} in org/repo (step sa:p${n}.1).`, mentions: [LEAD], needs: "action" }),
      ];
    } else if (lead && users.includes("no longer runs")) {
      // the stall check of the lead's own program: its worker is gone and nobody posted
      const w = id(/worker (\S+) no longer runs/);
      const step = id(/STALLED: (\S+) /);
      kind = "lead-gone";
      steps = [
        f.call("task_update", { step, notes: `The program saw that worker ${w} no longer runs; the ball is with this lead.` }),
        f.call("matrix_send", { report: true, body: `Report: the program says ${w} is gone; I have the ball.`, mentions: [SA], needs: "action" }),
      ];
    } else if (lead && users.includes("The worker stopped:")) {
      kind = "lead-crashed";
      steps = [
        f.call("task_update", { step: "p2.1", to: "active", notes: "The worker crashed (exit 3); the ball is back with this lead." }),
        f.call("matrix_send", { report: true, body: "Report: the worker for the crash crashed; I have the ball and will retry.", mentions: [SA], needs: "action" }),
      ];
    } else if (lead && users.includes("done 1:")) {
      kind = "lead-report";
      const job = /Job (\S+) for a \(step (\S+)\)/.exec(users);
      steps = [f.call("matrix_send", { report: true, body: `Report: ${job?.[1]} finished step ${job?.[2]} in org/repo.`, mentions: [SA], needs: "action" })];
    } else if (lead && users.includes("held unpushed work")) {
      kind = "lead-leftover";
      steps = [f.call("task_update", { step: "p2.1", notes: "The archived work of the crashed job is to be looked at; ball with this lead." }), f.call("matrix_send", { body: "Noted: I will look at the archived work.", mentions: [] })];
    } else if (lead && users.includes("[owner, event") && users.includes(ASK4)) {
      kind = "lead-retry";
      steps = [
        f.call("worker_request", { kind: "claude", repo: "org/repo", step: "p2.1", priority: 3, brief: BRIEF4 }),
        f.call("matrix_send", { body: "Asked for a worker for the retry.", mentions: [] }),
      ];
    } else if (lead && users.includes("[owner, event") && users.includes(DM3)) {
      kind = "lead-dm";
      steps = [
        f.call("task_plan", { instruction: id(/\[owner, event (\$\S+)\]/), title: "Report on the flaky test", steps: [{ title: "Tell the owner where the flaky test stands", done_when: { type: "owner_confirms" } }] }),
        f.call("matrix_send", { body: "The flaky test is being fixed; a worker has the brief.", mentions: [OWNER] }),
      ];
    } else if (lead && users.includes(`[${SA}, event`) && users.includes("the crash CRASH")) {
      kind = "lead-ask-crash";
      steps = [
        f.call("task_plan", { title: "Crash", steps: [{ title: "Look into the crash in org/repo", done_when: { type: "owner_confirms" } }] }),
        f.call("worker_request", { kind: "claude", repo: "org/repo", step: "p2.1", priority: 3, brief: BRIEF2 }),
        f.call("matrix_send", { body: "Asked for a worker for the crash.", mentions: [] }),
      ];
    } else if (lead && users.includes(`[${SA}, event`)) {
      kind = "lead-ask";
      steps = [
        f.call("task_plan", { title: "Flaky test", steps: [{ title: "Fix the flaky test in org/repo", done_when: { type: "owner_confirms" } }] }),
        f.call("worker_request", { kind: "claude", repo: "org/repo", step: "p1.1", priority: 3, brief: BRIEF1 }),
        f.call("matrix_send", { body: "Asked for a worker.", mentions: [] }),
      ];
    } else throw new Error(`unscripted run (${lead ? "lead" : "superagent"}): ${users.slice(-300)}`);

    if (at === 0) calls.push(kind);
    const s = at < steps.length ? steps[at] : f.say("done");
    return typeof s === "function" ? s() : s;
  }));
}
