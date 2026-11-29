import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GhCli } from "../src/github.js";
import { tmp } from "./helpers.js";

const PATH = process.env.PATH;
afterEach(() => { process.env.PATH = PATH; });

describe("GhCli", () => {
  it("kills a gh call that hangs and reports a timeout", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nexec sleep 30\n");
    chmodSync(join(bin, "gh"), 0o755);
    process.env.PATH = `${bin}:${PATH}`;
    const t0 = Date.now();
    await expect(new GhCli(200).pr("org/repo", 1)).rejects.toThrow(/gh pr view timed out after 0s|timed out/);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
