import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";

export class KindError extends Error {}

type FieldType = "string" | "strings" | "integer";
export interface Kind {
  name: string;
  description: string;
  /** What the program observes through the handle: the PR or the issue on GitHub, whether the worker still runs. */
  observe: Array<"pr" | "issue" | "worker">;
  /** The handle's fields; `required` ones must all be there before the step can be observed. */
  handle: Record<string, { type: FieldType; required: boolean }>;
  /** What `done_when` may say for this kind. */
  doneWhen: string[];
  /** Used when a step names none: the type, filled from the handle's fields of the same names. */
  defaultDoneWhen?: string;
}

type Entry = { kind: Kind } | { error: string };

/** The kinds the framework ships: `kinds/` at the root of the package, the same distance from `src/` and `dist/`. */
export const FRAMEWORK_KINDS_DIR = fileURLToPath(new URL("../../kinds/", import.meta.url));

const OBSERVE = ["pr", "issue", "worker"];

function parseKind(name: string, text: string): Kind {
  const t = parse(text) as any;
  if (typeof t.description !== "string") throw new KindError("`description` (a string) is missing");
  if (!Array.isArray(t.done_when) || !t.done_when.length || t.done_when.some((x: unknown) => typeof x !== "string")) throw new KindError("`done_when` must be a non-empty list of completion types");
  const observe = t.observe ?? [];
  if (!Array.isArray(observe) || observe.some((o: unknown) => !OBSERVE.includes(o as string))) throw new KindError(`\`observe\` may list only ${OBSERVE.join(", ")}`);
  const handle: Kind["handle"] = {};
  for (const [k, v] of Object.entries((t.handle ?? {}) as Record<string, unknown>)) {
    // #279: `strings` is a list of ids (handle.jobs = ["123", "456"]).
    const m = /^(string|strings|integer)(\?)?$/.exec(String(v));
    if (!m) throw new KindError(`handle field ${k}: "${v}" is not strings, integer, string?, strings? or integer?`);
    handle[k] = { type: m[1] as FieldType, required: !m[2] };
  }
  if (t.default_done_when !== undefined && !t.done_when.includes(t.default_done_when)) throw new KindError("`default_done_when` is not among `done_when`");
  return { name, description: t.description, observe, handle, doneWhen: t.done_when, defaultDoneWhen: t.default_done_when };
}

/** The kinds a ledger may use: `kinds/<kind>.toml` of the framework, then of the project (the project's wins). */
export class Kinds {
  private entries = new Map<string, Entry>();

  constructor(readonly dirs: string[]) {
    for (const dir of dirs) this.load(dir);
  }

  private load(dir: string): void {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".toml")) continue;
      const name = f.slice(0, -5);
      try {
        this.entries.set(name, { kind: parseKind(name, readFileSync(join(dir, f), "utf8")) });
      } catch (e) {
        this.entries.set(name, { error: `kinds/${f} is malformed: ${(e as Error).message}` });
      }
    }
  }

  names(): string[] {
    return [...this.entries.keys()].sort();
  }

  /** The kind, or the reason a step of this kind is refused. */
  get(name: string): Kind {
    const e = this.entries.get(name);
    if (!e) throw new KindError(`unknown kind "${name}": there is no kinds/${name}.toml (known: ${this.names().join(", ") || "none"})`);
    if ("error" in e) throw new KindError(e.error);
    return e.kind;
  }

  /** Check a handle against the kind; `complete` also demands the required fields. */
  checkHandle(kind: Kind, handle: Record<string, unknown>, complete: boolean): void {
    for (const [k, f] of Object.entries(kind.handle)) {
      const v = handle[k];
      if (v === undefined) {
        if (complete && f.required) throw new KindError(`kind ${kind.name}: the handle needs ${k}`);
        continue;
      }
      if (f.type === "string") { if (typeof v !== "string" || !v) throw new KindError(`kind ${kind.name}: handle.${k} must be a non-empty string`); }
      else if (f.type === "strings") { if (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string" || !x)) throw new KindError(`kind ${kind.name}: handle.${k} must be a non-empty list of strings`); }
      else if (!Number.isInteger(v)) throw new KindError(`kind ${kind.name}: handle.${k} must be an integer`);
    }
  }
}

let shipped: Kinds | undefined;
/** The framework's own kinds, read once. */
export function frameworkKinds(): Kinds {
  return (shipped ??= new Kinds([FRAMEWORK_KINDS_DIR]));
}

/** The framework's kinds and the project's own (`<configDir>/kinds/`). */
export function loadKinds(configDir?: string): Kinds {
  return new Kinds(configDir ? [FRAMEWORK_KINDS_DIR, join(configDir, "kinds")] : [FRAMEWORK_KINDS_DIR]);
}
