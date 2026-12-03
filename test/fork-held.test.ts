import { describe, expect, it } from "vitest";
import { forkHeld } from "../src/gates/approvals.js";

const api = (world: Record<string, unknown>) => async (path: string) => {
  if (path in world) return world[path];
  throw new Error(`404 ${path}`);
};

describe("fork-held", () => {
  it("lists the runs a fork's first-time contributor started and GitHub is holding", async () => {
    const world = {
      "repos/tensor4all/rsmpi-rt/actions/runs?status=action_required&per_page=50": {
        workflow_runs: [
          { id: 1999, name: "CI", pull_requests: [{ number: 9 }], head_repository: { owner: { login: "Benjamin" } }, created_at: "2026-12-03T12:50:00Z" },
        ],
      },
    };
    const out = await forkHeld(["--repos", "tensor4all/rsmpi-rt"], { apiJson: api(world) });
    expect(out).toBe('tensor4all/rsmpi-rt#9 run 1999 "CI" by Benjamin waits for approval (started 2026-12-03 12:50)\n');
  });

  it("says nothing when nothing waits, and needs --repos", async () => {
    const world = { "repos/a/b/actions/runs?status=action_required&per_page=50": { workflow_runs: [] } };
    expect(await forkHeld(["--repos", "a/b"], { apiJson: api(world) })).toBe("");
    await expect(forkHeld([], { apiJson: api(world) })).rejects.toThrow(/--repos/);
  });
});
