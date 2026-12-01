/** What a CLI session reports to the runner. The runner knows nothing else about Claude Code, Codex or pi. */
export type CliEvent =
  /** One line for the slot's log: a turn's text, a tool call, a tool result, anything the CLI said. */
  | { kind: "log"; line: string }
  /** The CLI finished the turn that was last sent. `ok` false: it ended in an error (`text` says which). */
  | { kind: "turn_end"; ok: boolean; text: string; /** Tools the CLI wanted and was not allowed to use. */ denials: string[] };

export interface CliExit {
  code: number | null;
  signal: string | null;
  /** The last lines the CLI wrote to stderr. */
  stderrTail: string[];
}

/** A running CLI that keeps its session across turns. */
export interface CliProcess {
  onEvent(cb: (e: CliEvent) => void): void;
  /** Starts the next turn with this user message. Called only when the previous turn has ended. */
  sendTurn(text: string): void;
  /** SIGTERM, then SIGKILL after a grace period. */
  kill(): void;
  readonly exit: Promise<CliExit>;
}

/**
 * One CLI kind. Claude Code is implemented (`claude -p --input-format stream-json ...`); Codex (`codex exec --json`, then
 * `codex exec resume <id>` for each next turn) and pi (its RPC mode) fit this interface: each turns its protocol into
 * `log` and `turn_end` events and takes a turn as text.
 */
export interface CliAdapter {
  readonly name: string;
  spawn(): CliProcess;
}
