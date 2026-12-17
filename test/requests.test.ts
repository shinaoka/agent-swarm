import { describe, expect, it } from "vitest";
import { RequestBook } from "../src/worker-requests.js";
import { tmp } from "./helpers.js";


describe("a refused request does not block a corrected one (#108)", () => {
  it("is out of the queue, and the re-post is not a duplicate", () => {
    const b = new RequestBook(tmp());
    const base = { lead: "lead-a", kind: "agy", repo: "org/repo", step: "p1.1", priority: 3, brief: "x", sender: "@lead-a:x", at: "2026-12-11T10:00:00Z" };
    b.add({ ...base, id: "$r1" });
    // told to wait, then refused: both answers, in that order
    b.wait("$r1", new Date("2026-12-11T11:00:00Z"), new Date("2026-12-11T10:10:00Z"));
    b.close("$r1", "refused", "the repo is empty", new Date("2026-12-11T10:20:00Z"));
    expect(b.pending().map((r) => r.id)).toEqual([]);
    expect(b.duplicateOf("lead-a", "p1.1", "$r2", "agy", Date.parse("2026-12-11T10:30:00Z"))).toBeUndefined();
  });
});


describe("an open request blocks a retry whatever its age (#179)", () => {
  it("an unanswered request from an hour ago still blocks; a withdrawn one does not", () => {
    const b = new RequestBook(tmp());
    const base = { lead: "lead-a", kind: "agy", repo: "org/repo", step: "p2.2", priority: 3, brief: "x", sender: "@lead-a:x", at: "2026-12-11T10:00:00Z" };
    b.add({ ...base, id: "$r1" });
    // the old ten-minute expiry let the lead's retry (released at ten minutes) sit beside the first
    expect(b.duplicateOf("lead-a", "p2.2", "$r2", "agy", Date.parse("2026-12-11T11:00:00Z"))).toMatchObject({ id: "$r1" });
    b.close("$r1", "cancelled", "withdrawn by the lead", new Date("2026-12-11T11:05:00Z"));
    expect(b.duplicateOf("lead-a", "p2.2", "$r2", "agy", Date.parse("2026-12-11T11:06:00Z"))).toBeUndefined();
  });
});
