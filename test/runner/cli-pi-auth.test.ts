import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dirname, "..", "..", "src", "runner", "cli.ts");

/** Run the runner CLI's own parser (tsx via node's type stripping is not available here, so the built file is used). */
function run(args: string[]): { code: number; err: string } {
  const cfg = join(tmpdir(), `runner-config-${process.pid}.json`);
  writeFileSync(cfg, "{}");
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, "..", "..", "dist", "runner", "cli.js"), ...args, "--config", cfg], { encoding: "utf8", stdio: "pipe" });
    return { code: 0, err: "" };
  } catch (e) {
    const err = e as { status?: number; stderr?: string };
    return { code: err.status ?? 1, err: err.stderr ?? "" };
  }
}

describe("--pi-auth self reaches the provider branch (#129)", () => {
  it("does not demand an api-key-env, and does not reject the flag as unknown", () => {
    const r = run(["--cli", "pi", "--provider", "openai-codex", "--model", "gpt-6.2-astra", "--pi-auth", "self"]);
    // the first line is the error; the usage text below it mentions every flag, so only the first line is evidence
    const first = r.err.split("\n")[0];
    expect(first).not.toContain("api-key-env");
    expect(first).not.toContain("unknown argument");
    // it stops at the next thing it needs, which is the channel config
    expect(first).toContain("homeserver");
  });
});
