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
/** Words that go on after a closing brace in PowerShell (`} catch {`). */
const AFTER_BRACE: ReadonlySet<string> = new Set(["catch", "finally", "else", "elseif", "while", "until"]);
/** Words after which another command starts. */
const PREFIXES: ReadonlySet<string> = new Set(["if", "while", "until", "then", "else", "elif", "do", "{", "!", "time"]);

/** One command being read: its first words, where it starts in the line, and whether it runs whatever came before it. */
interface Command {
  words: string[];
  start: number;
  sure: boolean;
  /** The command's last word, which `words` may not hold. */
  last: string;
  /** The body of a function (`f() {`), which only a call runs. */
  body: boolean;
}

const commandAt = (start: number, sure = true, body = false): Command => ({ words: [], start, sure, last: "", body });

/** How many words of a command are kept: enough for the block words before an `exit`. */
const MAX_WORDS = 8;

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t";
const endsWord = (ch: string | undefined): boolean => ch === undefined || isBlank(ch) || ";&|()<>".includes(ch);

/** Whether a word ends with a `$` that is not the second one of `$$` (the shell's own process id). */
function endsWithDollar(word: string): boolean {
  let from = word.length;
  while (from > 0 && word[from - 1] === "$") from--;
  return (word.length - from) % 2 === 1;
}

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

/** The words of a line and the separators between its commands. */
const WORDS = /[;&|]+|[^\s;&|]+/g;

/** What closes a block, by the word that opens it. */
export type BlockKind = "}" | ")" | "fi" | "done" | "esac";
const OPENING: ReadonlyMap<string, BlockKind> = new Map([
  ["if", "fi"],
  ["for", "done"],
  ["while", "done"],
  ["until", "done"],
  ["select", "done"],
  ["case", "esac"],
] as const);
const CLOSING: ReadonlySet<string> = new Set<BlockKind>(["fi", "done", "esac"]);

/** A word of a line that opens or closes a block, and where it stands. */
export interface BlockMove {
  kind: BlockKind;
  opens: boolean;
  at: number;
}

/**
 * The words of a line that open and close blocks: rough on purpose, see `closersAfter`. A bracket counts wherever it
 * stands. A block word counts only where a command starts, so the `done` of `echo done` closes nothing: at the start of
 * the line, after a separator, after a word such as `then`, and after a bracket or another closer (`{ a; } fi`).
 */
export function blockMoves(text: string): BlockMove[] {
  const moves: BlockMove[] = [];
  let starts = true;
  for (const { 0: word, index: at } of text.matchAll(WORDS)) {
    if (word.startsWith("#")) break;
    const opened = starts ? OPENING.get(word) : undefined;
    const closes: boolean = starts && CLOSING.has(word);
    if (opened !== undefined) moves.push({ kind: opened, opens: true, at });
    else if (closes) moves.push({ kind: word as BlockKind, opens: false, at });
    else if (word === "(") moves.push({ kind: ")", opens: true, at });
    else if (word.endsWith("{")) moves.push({ kind: "}", opens: true, at });
    else if (word.startsWith("}")) moves.push({ kind: "}", opens: false, at });
    else if (word.startsWith(")")) moves.push({ kind: ")", opens: false, at });
    starts = closes || (starts && PREFIXES.has(word)) || /^[;&|]|^[)}]|[({)]$/.test(word);
  }
  return moves;
}

/** The closers minus the openers of a text, and the most that difference reaches on the way. */
function blockWords(text: string): { net: number; peak: number } {
  let net = 0;
  let peak = 0;
  for (const { opens } of blockMoves(text)) {
    net += opens ? -1 : 1;
    peak = Math.max(peak, net);
  }
  return { net, peak };
}

/**
 * For each line, how many blocks the lines after it close that they do not open. An `exit` with such a closer after it may
 * stand in a block this reader did not recognise (a function whose `{` has a line of its own, a group in a pipe, a
 * PowerShell `catch`), so it does not end the script. A block that opens after the `exit` closes after it too, and counts
 * for nothing.
 */
function closersAfter(lines: readonly string[]): number[] {
  const after = lines.map(() => 0);
  let most = 0;
  for (let at = lines.length - 1; at >= 0; at--) {
    after[at] = most;
    const { net, peak } = blockWords(lines[at] as string);
    most = Math.max(peak, net + most);
  }
  return after;
}

/** How many `exit` commands of one script are asked about; past it none ends the script. */
const MAX_EXITS = 64;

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
  /** The open string is `$'…'`, where a backslash escapes the next character, a quote too. */
  let ansi = false;
  let quoteLine = 0;
  let dead = false;
  let after: number[] | undefined;
  let asked = 0;
  /** Whether a block may close after `rest` starts: the line from the `exit` on. */
  const inBlock = (index: number, rest: string): boolean => {
    asked += 1;
    if (asked > MAX_EXITS) return true;
    after ??= closersAfter(lines);
    const { net, peak } = blockWords(rest);
    return peak > 0 || net + (after[index] as number) > 0;
  };
  /** Inside `[[ … ]]`, where parentheses, bars and ampersands are part of the test. */
  let test = false;
  let command: Command = commandAt(0);

  /** Ends the command at `end`; true when the script ends with it. */
  const finish = (separator: string): "exit" | "exec" | null => {
    const { words, sure, body, last } = command;
    let at = 0;
    let plain = true;
    let opened = false;
    const outside = depth === 0 && cases === 0 && parens.length === 0;
    for (;;) {
      const word = words[at];
      if (word === undefined) break;
      if (word === "case") cases += 1;
      else if (word === "esac") cases = Math.max(0, cases - 1);
      else if (word === "{" && at === 0 && sure && outside && !body) {
        // A plain group (`{ exit 0; }`) runs as the lines around it do.
        at += 1;
        continue;
      } else if (OPENERS.has(word)) {
        // `if ($a) {` opens one block, not two.
        if (!opened || word !== "{") depth += 1;
        opened = true;
      } else if (CLOSERS.has(word)) {
        depth = Math.max(0, depth - 1);
        if (word === "}" && AFTER_BRACE.has(words[at + 1] ?? "")) {
          plain = false;
          at += 1;
          if (last === "{") depth += 1;
          break;
        }
      } else if (last === "{") depth += 1; // `function f {`, and PowerShell's `try {` and `ForEach-Object {`.
      if (!PREFIXES.has(word)) break;
      plain = false;
      at += 1;
    }
    if (!plain || !sure || depth > 0 || cases > 0 || parens.length > 0) return null;
    if (separator === "|" || separator === "&") return null;
    if (words[at] === "exit") return "exit";
    // `exec 3>&1` only moves a descriptor; `exec <program>` replaces the shell.
    return words[at] === "exec" && /^[A-Za-z./"'$]/.test(words[at + 1] ?? "") ? "exec" : null;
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
      if (word === "") return;
      if (word === "[[" && command.words.every((before) => PREFIXES.has(before))) test = true;
      if (command.words.length < MAX_WORDS) command.words.push(word);
      command.last = word;
      word = "";
    };
    /** Ends a command at a separator; true when nothing after it runs. */
    const end = (separator: string, at: number): boolean => {
      pushWord();
      const over = finish(separator);
      if (over !== null && !inBlock(index, text.slice(command.start))) {
        dead = true;
        kept = raw.slice(0, cut + (over === "exit" ? command.start : at));
        return true;
      }
      command = commandAt(at, separator !== "&&" && separator !== "||" && separator !== "|");
      return false;
    };
    let i = 0;
    while (i < text.length) {
      const ch = text[i] as string;
      if (quote !== "") {
        if (ch === "\\" && (quote === '"' || ansi)) i += 1;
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
        ansi = ch === "'" && endsWithDollar(word);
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
      if (test && text.startsWith("]]", i)) {
        test = false;
        word += "]]";
        i += 2;
        continue;
      }
      if (test) {
        word += ch;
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
        pushWord();
        let after = i + 1;
        while (isBlank(text[after])) after++;
        if (text[after] === ")" && !"$<>=".includes(text[i - 1] ?? " ")) {
          // `f()`: what comes next is the body of a function.
          command = commandAt(after + 1, true, true);
          i = after + 1;
          continue;
        }
        // The command around it goes on after the parenthesis: `if (cd docs && make); then`, `x=$(date)`.
        parens.push(command.words.length > 0 ? command : null);
        command = commandAt(i + 1);
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (cases > 0 && parens.length === 0) {
          // The end of a `case` pattern.
          word = "";
          command = commandAt(i + 1);
        } else {
          pushWord();
          finish(")");
          const outer = parens.pop();
          command = outer ?? commandAt(i + 1);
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
    // An arithmetic expression ends with its line; a `((` that only opened two subshells must not hide the rest.
    arithmetic = 0;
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
