import { Memory } from "./memory.js";

/**
 * A run that a cap stopped ends mid-thought, and the next run starts from the ledger without the question the cut run was
 * about to ask: it re-derives the state and asks again (issue #81). This appends the last words to `handoff.md`, which
 * every run reads at the top of its context, so the work continues instead of being repeated.
 */
export function writeCutOffHandoff(memory: Memory, limit: string, lastWords: string, now: string, log?: (m: string) => void): void {
  try {
    const said = lastWords.trim();
    const note = [
      `## Cut off by ${limit} (${now})`,
      said ? "The run ended mid-thought. Its last words, which may be the ask it did not finish:" : "The run ended mid-thought with no last words.",
      ...(said ? ["```", said.length > 1500 ? `${said.slice(0, 1500)}\n…[${said.length - 1500} more]` : said, "```"] : []),
      "Carry this out before re-deriving it from the ledger; do not ask the owner the same thing twice.",
      "",
    ].join("\n");
    // `read` throws when the file does not exist yet (a first cut-off), which is not an error here.
    const had = (() => { try { return memory.read("handoff.md"); } catch { return ""; } })();
    memory.append("handoff.md", (had ? "\n" : "") + note);
  } catch (e) { log?.(`could not write the cut-off handoff: ${e}`); }
}
