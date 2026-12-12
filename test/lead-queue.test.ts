import { describe, expect, it } from "vitest";

describe("the standing queue of ai-ready issues (#119)", () => {
  it("orders bugs before features, then oldest first, and leaves out what a step already names", async () => {
    const { queueCandidatesFor } = await import("../src/lead.js");
    const issues = [
      { repo: "org/repo", number: 10, title: "a feature", labels: ["ai-ready"], createdAt: "2026-11-01T00:00:00Z", url: "u10", assignee: "" },
      { repo: "org/repo", number: 11, title: "a bug", labels: ["ai-ready", "bug"], createdAt: "2026-12-01T00:00:00Z", url: "u11", assignee: "" },
      { repo: "org/repo", number: 12, title: "someone else's", labels: ["ai-ready"], createdAt: "2026-10-01T00:00:00Z", url: "u12", assignee: "another-human" },
      { repo: "org/repo", number: 13, title: "no label", labels: [], createdAt: "2026-09-01T00:00:00Z", url: "u13", assignee: "" },
      { repo: "org/repo", number: 14, title: "older feature", labels: ["ai-ready"], createdAt: "2026-08-01T00:00:00Z", url: "u14", assignee: "" },
      { repo: "org/repo", number: 15, title: "already planned", labels: ["ai-ready"], createdAt: "2026-07-01T00:00:00Z", url: "u15", assignee: "" },
    ];
    const got = queueCandidatesFor({ issues, planned: ["org/repo#15"], owner: "shinaoka", want: 3, todo: 0 });
    expect(got.map((x: string) => x.split(" ")[1])).toEqual(["org/repo#11", "org/repo#14", "org/repo#10"]);
  });

  it("asks for nothing when the queue is already full", async () => {
    const { queueCandidatesFor } = await import("../src/lead.js");
    expect(queueCandidatesFor({ issues: [{ repo: "org/repo", number: 1, title: "x", labels: ["ai-ready"], createdAt: "", url: "", assignee: "" }], planned: [], owner: "o", want: 1, todo: 1 })).toEqual([]);
  });
});
