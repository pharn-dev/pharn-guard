import { indentOf } from "./yamlLines.js";

/**
 * Which lines of a step's `run:` text a shell runs (CORE-1607). A test command that stays in the script but moves into a
 * heredoc, into a string or behind `exit 0` no longer runs, although its words are still there. This is no shell parser: it
 * knows quotes, comments, heredocs, the block words and the separators, in one pass with no backtracking. Where the
 * nesting is not plain it leaves the line as one that runs, so a script it does not follow gives no new finding.
 */

/** A line as the shell reaches it: its text up to an `exit` on it, and whether it is only text (a heredoc, a string). */
export interface LiveLine {
  text: string;
  held: boolean;
}

/** Words that open a block, inside which an `exit` may not be reached. */
const OPENERS: ReadonlySet<string> = new Set(["if", "for", "while", "until", "select", "{"]);
const CLOSERS: ReadonlySet<string> = new Set(["fi", "done", "}"]);
/** Words after which another command starts. */
const PREFIXES: ReadonlySet<string> = new Set(["if", "while", "until", "then", "else", "elif", "do", "{", "!", "time"]);

/** One command being read: its first words, where it starts in the line, and whether it runs whatever came before it. */
interface Command {
  words: string[];
  start: number;
  sure: boolean;
}

/** How many words of a command are kept: enough for the block words before an `exit`. */
const MAX_WORDS = 8;

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t";
const endsWord = (ch: string | undefined): boolean => ch === undefined || isBlank(ch) || ";&|()<>".includes(ch);

/** The end marker a heredoc operator names from `at` on (quotes and backslashes gone), and where it ends. */
function heredocTag(text: string, at: number): { tag: string; end: number } {
  let i = at;
  while (isBlank(text[i])) i++;
  let tag = "";
  let quote = "";
  for (; i < text.length; i++) {
    const ch = text[i] as string;
    if (quote !== "") {
      if (ch === quote) quote = "";
      else tag += ch;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (endsWord(ch)) break;
    else if (ch !== "\\") tag += ch;
  }
  return { tag, end: i };
}

/**
 * The lines of a script as the shell reaches them: null for a line after an `exit` or `exec` that surely runs (a command
 * of its own, outside every block, function and subshell, not after `&&`, `||` or a pipe), `held` for a line inside a
 * heredoc or a string opened on an earlier line. A string that never closes holds nothing: the shell refuses that script.
 */
export function liveLines(lines: readonly string[]): (LiveLine | null)[] {
  const found: (LiveLine | null)[] = [];
  const margin = lines[0] === undefined ? 0 : indentOf(lines[0]);
  const heredocs: { tag: string; tabs: boolean }[] = [];
  /** The open parentheses: a substitution or an array gives back the command around it, a group or a function does not. */
  const parens: (Command | null)[] = [];
  let depth = 0;
  let cases = 0;
  let arithmetic = 0;
  let quote = "";
  let quoteLine = 0;
  let dead = false;
  let command: Command = { words: [], start: 0, sure: true };

  /** Ends the command at `end`; true when the script ends with it. */
  const finish = (separator: string): "exit" | "exec" | null => {
    const { words, sure } = command;
    let at = 0;
    let plain = true;
    for (;;) {
      const word = words[at];
      if (word === undefined) break;
      if (word === "case") cases += 1;
      else if (word === "esac") cases = Math.max(0, cases - 1);
      else if (OPENERS.has(word)) depth += 1;
      else if (CLOSERS.has(word)) depth = Math.max(0, depth - 1);
      else if (word === "function" && words.includes("{")) depth += 1;
      if (!PREFIXES.has(word)) break;
      plain = false;
      at += 1;
    }
    if (!plain || !sure || depth > 0 || cases > 0 || parens.length > 0) return null;
    if (separator === "|" || separator === "&") return null;
    if (words[0] === "exit") return "exit";
    // `exec 3>&1` only moves a descriptor; `exec <program>` replaces the shell.
    return words[0] === "exec" && words[1] !== undefined && /^[A-Za-z./]/.test(words[1]) ? "exec" : null;
  };

  for (const [index, raw] of lines.entries()) {
    const text = raw.slice(Math.min(margin, indentOf(raw)));
    const cut = raw.length - text.length;
    const open = heredocs[0];
    if (open !== undefined) {
      let line = text;
      if (open.tabs) while (line.startsWith("\t")) line = line.slice(1);
      if (line === open.tag) heredocs.shift();
      found.push({ text: raw, held: true });
      continue;
    }
    if (dead) {
      found.push(null);
      continue;
    }
    const held = quote !== "";
    let kept = raw;
    let word = "";
    let continued = false;
    if (command.words.length === 0) command.start = 0;
    const pushWord = () => {
      if (word !== "" && command.words.length < MAX_WORDS) command.words.push(word);
      word = "";
    };
    /** Ends a command at a separator; true when nothing after it runs. */
    const end = (separator: string, at: number): boolean => {
      pushWord();
      const over = finish(separator);
      if (over !== null) {
        dead = true;
        kept = raw.slice(0, cut + (over === "exit" ? command.start : at));
        return true;
      }
      command = { words: [], start: at, sure: separator !== "&&" && separator !== "||" && separator !== "|" };
      return false;
    };
    let i = 0;
    while (i < text.length) {
      const ch = text[i] as string;
      if (quote !== "") {
        if (ch === "\\" && quote === '"') i += 1;
        else if (ch === quote) quote = "";
        i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 === text.length) continued = true;
        else word += ch;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        quoteLine = index;
        word += ch;
        i += 1;
        continue;
      }
      if (ch === "#" && word === "") break;
      if (isBlank(ch)) {
        pushWord();
        i += 1;
        continue;
      }
      if (ch === "(" && text[i + 1] === "(") {
        arithmetic += 1;
        i += 2;
        continue;
      }
      if (ch === ")" && arithmetic > 0) {
        if (text[i + 1] === ")") {
          arithmetic -= 1;
          i += 1;
        }
        i += 1;
        continue;
      }
      if (arithmetic > 0) {
        i += 1;
        continue;
      }
      if (ch === "<" && text[i + 1] === "<") {
        if (text[i + 2] === "<") {
          i += 3;
          continue;
        }
        const tabs = text[i + 2] === "-";
        const { tag, end: after } = heredocTag(text, i + (tabs ? 3 : 2));
        if (tag !== "") heredocs.push({ tag, tabs });
        pushWord();
        i = Math.max(after, i + 2);
        continue;
      }
      if (ch === "(") {
        const inner = "$<>=".includes(text[i - 1] ?? " ");
        pushWord();
        parens.push(inner ? command : null);
        command = { words: [], start: i + 1, sure: true };
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (cases > 0 && parens.length === 0) {
          // The end of a `case` pattern.
          word = "";
          command = { words: [], start: i + 1, sure: true };
        } else {
          pushWord();
          finish(")");
          const outer = parens.pop();
          command = outer ?? { words: [], start: i + 1, sure: true };
        }
        i += 1;
        continue;
      }
      const redirects = ch === "&" && (text[i - 1] === ">" || text[i - 1] === "<" || text[i + 1] === ">");
      if (ch === ";" || ch === "|" || (ch === "&" && !redirects)) {
        const separator = ch !== ";" && text[i + 1] === ch ? ch + ch : ch;
        if (end(separator, i + separator.length)) break;
        i += separator.length;
        continue;
      }
      word += ch;
      i += 1;
    }
    if (!dead && quote === "" && !continued) {
      pushWord();
      // An operator at the end of a line goes on with the next one.
      if (command.words.length > 0) end("\n", text.length);
    } else pushWord();
    found.push({ text: kept, held });
  }
  if (quote !== "") {
    for (let at = quoteLine + 1; at < lines.length; at++) found[at] = { text: lines[at] as string, held: false };
  }
  return found;
}
