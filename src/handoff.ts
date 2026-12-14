import { writeFileSync } from "node:fs";
import { Memory } from "./memory.js";

/**
 * A run that a cap stopped ends mid-thought, and the next run starts from the ledger without the question the cut run was
 * about to ask: it re-derives the state and asks again (issue #81). This appends the last words to `handoff.md`, which
 * every run reads at the top of its context, so the work continues instead of being repeated.
 */
/** How much of `handoff.md` a run carries: past this, the cap is the file's own budget, not the model's (#144). */
export const HANDOFF_CAP = 6000;

/** Keep the head (what the agent chose to keep) and the newest cut-off note, and say what was dropped. */
function truncateHandoff(text: string): string {
  const cut = text.indexOf("## Cut off by");
  const head = cut >= 0 ? text.slice(0, cut).trimEnd() : text.trimEnd();
  const note = cut >= 0 ? text.slice(cut).trimEnd() : "";
  const room = Math.max(500, HANDOFF_CAP - note.length - 80);
  const keptHead = head.length > room ? `${head.slice(0, room)}\n…[${head.length - room} characters dropped by the ${HANDOFF_CAP}-byte cap]` : head;
  return [keptHead, note].filter(Boolean).join("\n\n");
}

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
    // The note **replaces** the previous cut-off section instead of being appended after it (#144: 55 of them, 72 KB, read at
    // the top of every run). Only the newest is useful: the run it describes is the one that was cut off last.
    const kept = had.replace(/\n?## Cut off by [\s\S]*$/m, "").trimEnd();
    const joined = [kept, note.trim()].filter(Boolean).join("\n\n");
    const capped = joined.length > HANDOFF_CAP ? truncateHandoff(joined) : joined;
    writeFileSync(memory.path("handoff.md"), capped.endsWith("\n") ? capped : `${capped}\n`);
  } catch (e) { log?.(`could not write the cut-off handoff: ${e}`); }
}
