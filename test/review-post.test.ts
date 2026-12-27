import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_POST } from "../src/agentd/prepare.js";

describe("review-post: the jq filter survives the shell (#150)", () => {
  it("passes the whole filter, with the sha as a jq string, to gh", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-post-"));
    const script = join(dir, "review-post");
    writeFileSync(script, REVIEW_POST);
    chmodSync(script, 0o755);
    const log = join(dir, "gh.log");
    // a fake gh: records its arguments, answers the REST reads the script makes (#303: the head comes from the pulls API)
    writeFileSync(join(dir, "gh"), `#!/bin/sh
for a in "$@"; do printf 'ARG: %s\\n' "$a" >> ${log}; done
case "$2" in
  */pulls/*/reviews) echo "" ;;
  */pulls/*) echo "2fc2414800000000000000000000000000000000" ;;
  *) echo "" ;;
esac
`);
    chmodSync(join(dir, "gh"), 0o755);
    writeFileSync(join(dir, "body.md"), "Verdict body\n");
    execFileSync("sh", [script, "tensor4all/campaign-toolkit", "156", "APPROVE", join(dir, "body.md")], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, DRY: "1" } });
    const args = readFileSync(log, "utf8");
    // the filter reached gh as ONE argument, with the sha and the join separator quoted for the shell (#150, #160)
    expect(args).toContain('select(.commit_id == "2fc2414800000000000000000000000000000000")');
    expect(args).toContain('join(",")');
    expect(args).not.toContain('select(.commit_id == )');
    // #198: a provisional (truncated) verdict at the head does not block the full one
    expect(args).toContain("provisional|truncated");
  });
});
