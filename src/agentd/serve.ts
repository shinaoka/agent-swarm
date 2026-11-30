import { COMMANDS, parseCommand, UsageError, type Command } from "./args.js";

/** Exit 2 over serve-ssh: the command line is not one of the commands `agentd` offers a restricted key. */
export class Rejected extends Error {}

/** Unquoted words may hold only these; everything a shell treats specially (; & | $ ` < > ( ) * ? ! # ~ newline ...) is out. */
const BARE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Splits `SSH_ORIGINAL_COMMAND` the way the dispatcher quotes it (`'a' 'b c' 'it'\''s'`) and nothing richer: words
 * separated by spaces, single-quoted text literal, `\'` for a quote, safe bare words. Double quotes, other backslashes,
 * `$`, backticks, `;`, `|`, redirections and newlines outside quotes are refused. The result is never given to a shell.
 */
export function splitSshCommand(s: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let bare = "";
  const flushBare = () => {
    if (bare === "") return;
    if (!BARE.test(bare)) throw new Rejected(`refused: ${JSON.stringify(bare)} is not a plain word`);
    cur += bare;
    bare = "";
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      flushBare();
      inWord = true;
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Rejected("refused: unterminated quote");
      cur += s.slice(i + 1, j);
      i = j;
    } else if (c === "\\") {
      if (s[i + 1] !== "'") throw new Rejected("refused: a backslash only escapes a single quote");
      flushBare();
      inWord = true;
      cur += "'";
      i++;
    } else if (c === " ") {
      flushBare();
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
    } else {
      inWord = true;
      bare += c;
    }
  }
  flushBare();
  if (inWord) words.push(cur);
  return words;
}

/** The command a restricted key may run: one of spawn, list, tail, send, kill, exactly as `agentd` would parse it. */
export function sshCommand(original: string | undefined): Command {
  if (original === undefined || original.trim() === "") throw new Rejected("refused: no command (SSH_ORIGINAL_COMMAND is empty)");
  const words = splitSshCommand(original);
  if (words.length === 0 || !(COMMANDS as readonly string[]).includes(words[0])) throw new Rejected(`refused: ${JSON.stringify(words[0] ?? "")} is not an agentd command`);
  let c: Command;
  try {
    c = parseCommand(words);
  } catch (e) {
    if (e instanceof UsageError) throw new Rejected(`refused: ${e.message}`);
    throw e;
  }
  if (c.cmd === "serve-ssh" || c.cmd === "check") throw new Rejected(`refused: ${c.cmd} cannot be run over SSH`);
  return c;
}
