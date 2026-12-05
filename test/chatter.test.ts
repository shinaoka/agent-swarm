import { describe, expect, it } from "vitest";
import { SendGuard, isAcknowledgement, leadingMentions, withoutMentions } from "../src/chatter.js";

describe("acknowledgements", () => {
  it.each(["Noted.", "@lead-a:x Thanks!", "@superagent:x Got it, thanks.", "OK", "Understood. Will wait.", "Thank you", "Confirmed.", "Roger that.", "Sounds good."])("%s is one", (t) => {
    expect(isAcknowledgement(t)).toBe(true);
  });

  it.each([
    "Noted, but which repo?", // a question
    "Ok. Now run the tests on the branch and report the failures.", // an instruction
    "Done: commit 123dfabdf964c069e9e6b36b159b92266f27b4ea", // a result
    "Thanks, see https://example.test/pr/1", // a link
    "Got it. Please also tag it.", // a request
    "HELLO.md is committed on main and pushed.", // a report
    "Ok, 3 files changed", // a number
    "",
  ])("%s is not", (t) => {
    expect(isAcknowledgement(t)).toBe(false);
  });

  it("the mentions in front are not part of the text", () => {
    expect(leadingMentions("@a:x @b:y hello @c:z")).toEqual(["@a:x", "@b:y"]);
    expect(withoutMentions("@a:x @b:y hello @c:z")).toBe("hello @c:z");
  });
});

describe("the send guard", () => {
  const SA = "@superagent:x", LEAD = "@lead-a:x", OWNER = "@owner:x";
  let now = 1_000_000;
  const guard = () => new SendGuard({ clock: () => new Date(now) });

  it("lets the first message through and refuses the same one again in the same room and thread", () => {
    const g = guard();
    const m = { roomId: "!r", threadRoot: "$t", body: "Step p1.1 is waiting for the worker.", mentions: [] };
    expect(g.check(m)).toEqual({ ok: true });
    expect(g.check({ ...m, body: "  step p1.1 is waiting for the WORKER " })).toMatchObject({ ok: false, kind: "duplicate" });
    expect(g.check({ ...m, mentions: [OWNER] })).toMatchObject({ ok: false, kind: "duplicate" }); // the mentions do not make it new
    expect(g.check({ ...m, threadRoot: "$other" })).toEqual({ ok: true });
    expect(g.check({ ...m, roomId: "!other" })).toEqual({ ok: true });
    expect(g.check({ ...m, body: "Step p1.1 is done." })).toEqual({ ok: true });
  });

  it("forgets after the window", () => {
    const g = guard();
    const m = { roomId: "!r", body: "status", mentions: [] };
    expect(g.check(m).ok).toBe(true);
    now += 31 * 60_000;
    expect(g.check(m).ok).toBe(true);
  });

  it("refuses an acknowledgement to an agent, lets one to the owner or to nobody through", () => {
    const g = guard();
    expect(g.check({ roomId: "!r", body: "Noted, thanks.", mentions: [LEAD] })).toMatchObject({ ok: false, kind: "acknowledgement" });
    expect(g.check({ roomId: "!r", body: "Thanks, got it.", mentions: [SA, OWNER] })).toMatchObject({ ok: false, kind: "acknowledgement" });
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [OWNER] })).toEqual({ ok: true });
    expect(g.check({ roomId: "!r", body: "Understood.", mentions: [] })).toEqual({ ok: true });
    expect(g.check({ roomId: "!r", body: "Which repository?", mentions: [LEAD] })).toEqual({ ok: true });
  });

  it("a refused message is not remembered", () => {
    const g = guard();
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [LEAD] }).ok).toBe(false);
    expect(g.check({ roomId: "!r", body: "Noted.", mentions: [] }).ok).toBe(true);
  });
});

describe("a message that only says there is nothing to do", () => {
  it("is refused, while a result, a question or a correction is not", async () => {
    const g = new SendGuard({ clock: () => new Date("2026-03-01T10:00:00Z") });
    expect(g.check({ roomId: "!w:x", body: "@lead-a:x Info only, no action needed.", mentions: ["@lead-a:x"] })).toMatchObject({ ok: false, kind: "nothing_to_do" });
    expect(g.check({ roomId: "!w:x", body: "Nothing left to end — the errand is already moving.", mentions: ["@lead-a:x"] })).toMatchObject({ ok: false, kind: "nothing_to_do" });
    expect(g.check({ roomId: "!w:x", body: "@lead-a:x p35.1 is started: minisforum-w13.", mentions: ["@lead-a:x"] })).toEqual({ ok: true });
    expect(g.check({ roomId: "!w:x", body: "Is the slot free? No action needed if it is.", mentions: ["@lead-a:x"] })).toEqual({ ok: true }); // a question is not a status
  });
});

describe("a check that found nothing", () => {
  it("is refused like the other nothing-to-do statuses", () => {
    const g = new SendGuard({ clock: () => new Date("2026-03-01T10:00:00Z") });
    expect(g.check({ roomId: "!w:x", body: "Checked your report against the world — it holds, nothing else to say.", mentions: ["@lead-a:x"] })).toMatchObject({ ok: false, kind: "nothing_to_do" });
    expect(g.check({ roomId: "!w:x", body: "Checked the head: the review covers it; merging now.", mentions: ["@lead-a:x"] })).toEqual({ ok: true });
  });
});

describe("a confirmation is a nothing-to-do status", () => {
  it("is refused, while a report of a change is not", () => {
    const g = new SendGuard({ clock: () => new Date("2026-03-01T10:00:00Z") });
    // refused either as an acknowledgement or as a nothing-to-do status: both are "do not send this"
    expect(g.check({ roomId: "!w:x", body: "Confirmed against the world: it matches, nothing else.", mentions: ["@lead-a:x"] }).ok).toBe(false);
    expect(g.check({ roomId: "!w:x", body: "Confirmed: I pushed the fix and opened #12.", mentions: ["@lead-a:x"] })).toEqual({ ok: true });
  });
});
