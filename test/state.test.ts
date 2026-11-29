import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { cursorState } from "../src/state.js";
import { appendJsonl, readJsonl, writeJson } from "../src/util.js";
import { tmp } from "./helpers.js";

describe("state files", () => {
  it("refuse to start on a truncated cursors.json instead of replaying from nothing", () => {
    const dir = tmp();
    const s = cursorState(dir);
    s.value.feed = "c9";
    s.value.handled.push("$a");
    s.save();
    writeFileSync(join(dir, "cursors.json"), '{\n  "feed": "c9",\n  "thr'); // torn
    expect(() => cursorState(dir)).toThrow(/cursors\.json is corrupt.*Refusing to start/s);
    writeFileSync(join(dir, "cursors.json"), ""); // truncated to nothing
    expect(() => cursorState(dir)).toThrow(/Refusing to start/);
  });

  it("start fresh only when the file does not exist", () => {
    expect(cursorState(tmp()).value).toEqual({ threads: {}, handled: [] });
  });

  it("a torn write leaves the previous file usable, and the last generation is kept as .bak", () => {
    const dir = tmp();
    const s = cursorState(dir);
    s.value.feed = "c1"; s.save();
    s.value.feed = "c2"; s.save();
    expect(JSON.parse(readFileSync(join(dir, "cursors.json"), "utf8")).feed).toBe("c2");
    expect(JSON.parse(readFileSync(join(dir, "cursors.json.bak"), "utf8")).feed).toBe("c1");
    // a crash in the middle of the next write: the temp file is half written, the rename never happened
    writeFileSync(join(dir, `cursors.json.tmp-123`), '{"feed": "c3", "thr');
    expect(cursorState(dir).value.feed).toBe("c2");
    s.value.feed = "c3"; s.save(); // and the next real write is fine
    expect(cursorState(dir).value.feed).toBe("c3");
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-") && f !== "cursors.json.tmp-123")).toEqual([]);
  });

  it("writeJson leaves no temp file behind", () => {
    const dir = tmp();
    writeJson(join(dir, "x.json"), { a: 1 });
    expect(readdirSync(dir)).toEqual(["x.json"]);
  });
});

describe("JSONL", () => {
  it("drops a truncated last line, keeps a copy, and the next append starts on a clean line", () => {
    const p = join(tmp(), "e.jsonl");
    appendJsonl(p, { n: 1 });
    appendJsonl(p, { n: 2 });
    const whole = readFileSync(p, "utf8");
    writeFileSync(p, whole + '{"n": 3, "x"');
    expect(readJsonl(p)).toEqual([{ n: 1 }, { n: 2 }]);
    const copies = readdirSync(join(p, "..")).filter((f) => f.includes(".corrupt-"));
    expect(copies).toHaveLength(1);
    expect(readFileSync(join(p, "..", copies[0]), "utf8")).toBe(whole + '{"n": 3, "x"');
    appendJsonl(p, { n: 4 });
    expect(readJsonl(p)).toEqual([{ n: 1 }, { n: 2 }, { n: 4 }]);
  });

  it("still fails on a corrupt line in the middle", () => {
    const p = join(tmp(), "e.jsonl");
    writeFileSync(p, '{"n":1}\n{"n": \n{"n":3}\n');
    expect(() => readJsonl(p)).toThrow(/line 2 is not valid JSON/);
    writeFileSync(p, '{"n":1}\nnot json\n'); // a complete (newline-ended) bad last line is damage too
    expect(() => readJsonl(p)).toThrow(/line 2/);
  });

  it("the ledger loads the rest of a log whose last line was cut", () => {
    const root = tmp();
    const l = new Ledger(root);
    l.createPlan({ title: "T", thread: "$t", instruction: "$m", steps: [{ title: "a", done_when: { type: "owner_confirms" } }] }, "superagent");
    const path = join(root, "tasks", "events.jsonl");
    writeFileSync(path, readFileSync(path, "utf8") + '{"type":"step_s');
    const again = new Ledger(root);
    expect(again.plans()).toHaveLength(1);
    expect(again.steps()).toHaveLength(1);
  });
});
