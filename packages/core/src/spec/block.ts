import { utf8ByteLength } from "../text.js";
import { hasHiddenChar, parseTaskContract } from "./parse.js";
import { TASK_CONTRACT_MAX_BYTES, type TaskContractDocument, type TaskContractProblem } from "./types.js";

/**
 * Finds the task contract block in a pull request description: one fenced code block whose opening line is exactly three
 * backticks and `pharn-task-contract`. A reviewer has to be able to see what is read, and the author writes the whole
 * description, so this is not a Markdown parser but a scan that refuses whenever the text above the block could hide it
 * or change what it is on GitHub. A refusal costs the author one edit (the block goes first, where nothing is above it);
 * a wrong guess would let a folded block pass for one a reviewer saw.
 */

/** A longer description is refused unread; GitHub's own limit is 65,536 characters. */
const MAX_DESCRIPTION_UNITS = 262_144;
/** The longest run of spaces and tabs in a block: a longer one can push text out of a reviewer's view. */
const MAX_BLANK_RUN = 40;

const OPENING = /^```pharn-task-contract *$/;
const CLOSING = /^``` *$/;
const BLANK = /^[ \t]*$/;
/** An opening code fence: at most 3 spaces, 3 or more backticks (none in the info string) or tildes. */
const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/;
const LINE_COMMENT = /^ {0,3}<!--/;
const LINE_TAG = /^ {0,3}<\/?[A-Za-z]/;

/** Elements that begin a raw HTML block on any line, also inside a paragraph (CommonMark's sixth kind), that we allow. */
const BLOCK_TAG =
  /^ {0,3}<\/?(?:blockquote|caption|center|dd|details|div|dl|dt|figcaption|figure|h[1-6]|li|ol|p|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[ \t>]|\/>|$)/i;

const VOID = new Set(["area", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** Elements that can fold, hide or swallow what follows them. `details` is read in a raw HTML block only. */
const HIDING = new Set(
  (
    "applet audio canvas datalist details dialog embed frame frameset head iframe input link math meta noembed " +
    "noframes noscript object optgroup option plaintext pre script select style svg template textarea title video xmp"
  ).split(" "),
);

/** A tag as CommonMark spells one, with attribute values that hold no `<`, `>` or backtick, on one line. */
const TAG =
  /<([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"<>`]*"|'[^'<>`]*'|[^\s"'=<>`]+))?)*[ \t]*\/?>/y;
const CLOSING_TAG = /<\/([A-Za-z][A-Za-z0-9-]*)[ \t]*>/y;
const TAG_NAME = /<\/?([A-Za-z][^\s/<>`]*)/y;
/** `<https://…>`: a link in text, and in raw HTML an unknown tag; a quote in it could open an attribute value there. */
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>`"']*|[\w.+-]+@[\w.-]+)>/y;

/**
 * Text that can make a backtick mean something else than a code span's edge (an escape, a link target or label, a bare
 * URL, a table cell, a formula). A paragraph that holds any of it proves nothing about what its code spans cover.
 */
const SPAN_BREAKER = /[\\$|]|\]\(|\]\[|:\/\/|www\.|mailto:|xmpp:/i;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/**
 * The line with each code span blanked to backticks of the same length, or null when a backtick run has no partner on
 * the line. Runs pair as in CommonMark: with the next run of the same length.
 */
function maskCodeSpans(line: string): string | null {
  const runs = Array.from(line.matchAll(/`+/g), (m) => ({ at: m.index, length: m[0].length }));
  if (runs.length === 0) return line;
  const next: (number | undefined)[] = [];
  const latest = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const { length } = runs[i] as { length: number };
    next[i] = latest.get(length);
    latest.set(length, i);
  }
  let out = "";
  let from = 0;
  for (let i = 0; i < runs.length; ) {
    const partner = next[i];
    if (partner === undefined) return null;
    const open = runs[i] as { at: number };
    const close = runs[partner] as { at: number; length: number };
    const end = close.at + close.length;
    out += line.slice(from, open.at) + "`".repeat(end - open.at);
    from = end;
    i = partner + 1;
  }
  return out + line.slice(from);
}

interface Paragraph {
  /** Every backtick run pairs on its own line. */
  paired: boolean;
  /** `paired`, and nothing in the paragraph can change what a backtick means. */
  certain: boolean;
}

/** The paragraph of each line: a run of lines that are neither blank nor a fence, so never less than GitHub's own. */
function paragraphs(lines: readonly string[], masked: readonly (string | null)[]): Paragraph[] {
  const out: Paragraph[] = [];
  let current: Paragraph = { paired: true, certain: true };
  for (const [i, line] of lines.entries()) {
    if (BLANK.test(line) || FENCE.test(line)) {
      out.push({ paired: true, certain: true });
      current = { paired: true, certain: true };
      continue;
    }
    if (masked[i] === null) current.paired = false;
    if (!current.paired || SPAN_BREAKER.test(line)) current.certain = false;
    out.push(current);
  }
  return out;
}

const indentOf = (line: string): number => (/^ */.exec(line) as RegExpExecArray)[0].length;

type State =
  | { kind: "text" }
  | { kind: "fence"; char: string; length: number; indent: number }
  | { kind: "comment"; indent: number }
  /** A raw HTML block, up to the next blank line. `certain`: GitHub reads it as one too, whatever stands above. */
  | { kind: "html"; indent: number; certain: boolean; opened: number };

/** What the text above a block can still do to it. */
class Above {
  /** Something above could hide the block, or we cannot tell. */
  unclear = false;
  readonly open: string[] = [];

  /** Reads the rest of a line that is raw HTML: every tag is real, and `openedHere` is the stack when the block began. */
  readRaw(line: string, from: number, closes: (depth: number) => boolean): void {
    for (let i = line.indexOf("<", from); i !== -1 && !this.unclear; i = line.indexOf("<", i)) {
      if (line.startsWith("<!--", i)) {
        i = this.skipComment(line, i);
        continue;
      }
      const autolink = matchAt(AUTOLINK, line, i);
      if (autolink !== null) {
        i += autolink[0].length;
        continue;
      }
      const tag = matchAt(TAG, line, i);
      if (tag !== null) {
        this.push(tag[1] as string, "raw");
        i += tag[0].length;
        continue;
      }
      const closing = matchAt(CLOSING_TAG, line, i);
      if (closing !== null) {
        this.pop(closing[1] as string, closes);
        i += closing[0].length;
        continue;
      }
      if (/[A-Za-z/!?]/.test(line[i + 1] ?? "")) this.unclear = true;
      i++;
    }
  }

  /**
   * Reads a line of ordinary text (or of an HTML block GitHub may read as a paragraph). Tags inside a code span count
   * for nothing, except one that hides what follows: that is believed only in a paragraph whose spans are certain.
   */
  readText(line: string, masked: string | null, paragraph: Paragraph, mayBeRaw: boolean): void {
    const text = paragraph.paired && masked !== null ? masked : line;
    if (text !== line && (mayBeRaw || !paragraph.certain) && this.namesHiding(line)) {
      this.unclear = true;
      return;
    }
    const depth = this.open.length;
    for (let i = text.indexOf("<"); i !== -1 && !this.unclear; i = text.indexOf("<", i)) {
      if (text.startsWith("<!--", i)) {
        i = this.skipComment(text, i, true);
        continue;
      }
      const autolink = matchAt(AUTOLINK, text, i);
      if (autolink !== null) {
        i += autolink[0].length;
        continue;
      }
      const name = matchAt(TAG_NAME, text, i)?.[1]?.toLowerCase();
      if (name === undefined) {
        if (/[!?]/.test(text[i + 1] ?? "")) this.unclear = true;
        i++;
        continue;
      }
      const tag = matchAt(TAG, text, i);
      const closing = tag === null ? matchAt(CLOSING_TAG, text, i) : null;
      if (HIDING.has(name)) this.unclear = true;
      else if (tag !== null) this.push(name, "text");
      // Only a tag opened on this line: GitHub may show a closing tag as text (in a link, a table, indented code).
      else if (closing !== null) this.pop(name, (top) => top >= depth);
      i += (tag ?? closing)?.[0].length ?? 1;
    }
  }

  /** Whether the text spells a tag of an element that hides what follows, also one that is cut off. */
  private namesHiding(text: string): boolean {
    for (const m of text.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)/g)) {
      if (HIDING.has((m[1] as string).toLowerCase())) return true;
    }
    return false;
  }

  /**
   * The index after a comment that ends on its line. In text, GitHub shows a comment that holds `--` as text, so the
   * tags in it would be real: one that holds `--` or `<` is unclear. A browser also ends a comment at `--!>`, and
   * reads `<!-->` as a whole one.
   */
  private skipComment(line: string, at: number, inText = false): number {
    const end = line.indexOf("-->", at + 4);
    const body = end === -1 ? "" : line.slice(at + 4, end);
    if (end === -1 || /^-?>/.test(body) || body.includes("--!>") || (inText && /--|<|-$/.test(body))) {
      this.unclear = true;
    }
    return end === -1 ? line.length : end + 3;
  }

  private push(rawName: string, where: "raw" | "text"): void {
    const name = rawName.toLowerCase();
    if (HIDING.has(name) && !(where === "raw" && name === "details")) this.unclear = true;
    // `/>` closes nothing in HTML, so `<details/>` stays open.
    if (!VOID.has(name)) this.open.push(name);
  }

  /** Closes the innermost open element; any other order, or a tag that may not be real, is unclear. */
  private pop(rawName: string, closes: (depth: number) => boolean): void {
    const top = this.open.length - 1;
    // Nothing is open: a stray closing tag hides nothing.
    if (top === -1) return;
    if (this.open[top] !== rawName.toLowerCase() || !closes(top)) this.unclear = true;
    else this.open.pop();
  }

  get hides(): boolean {
    return this.unclear || this.open.length > 0;
  }
}

type FoundBlock =
  { kind: "none" } | { kind: "block"; text: string } | { kind: "refused"; problem: TaskContractProblem };

/** The one block of a description, or why it cannot be used. One pass over the lines, and linear in the text. */
function findBlock(description: string): FoundBlock {
  const refused = (reason: Exclude<TaskContractProblem["reason"], "invalid">): FoundBlock => ({
    kind: "refused",
    problem: { reason },
  });
  if (description.length > MAX_DESCRIPTION_UNITS) return refused("too-large");
  // Most descriptions hold no block, whatever else is in them.
  if (!description.includes("```pharn-task-contract")) return { kind: "none" };

  const lines: string[] = [];
  const starts: number[] = [];
  let from = 0;
  for (const end of description.matchAll(/\r\n|\n|\r/g)) {
    lines.push(description.slice(from, end.index));
    starts.push(from);
    from = end.index + end[0].length;
  }
  lines.push(description.slice(from));
  starts.push(from);

  const masked = lines.map(maskCodeSpans);
  const paragraph = paragraphs(lines, masked);
  const above = new Above();
  const text: State = { kind: "text" };
  let state: State = text;
  let blocks = 0;
  let unclosed = false;
  let first: FoundBlock = { kind: "none" };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const blank = BLANK.test(line);
    const indent = indentOf(line);
    // A line further left can end the list an indented fence, comment or HTML block stands in, and the block with it.
    if (state.kind !== "text" && !blank && indent < state.indent) above.unclear = true;

    if (state.kind === "fence" && !(state.indent > 0 && OPENING.test(line))) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === state.char && closing.length >= state.length) state = text;
      continue;
    }
    if (OPENING.test(line)) {
      blocks++;
      // Where no later line closes a block, none closes the next one either: the lines are searched once.
      let end: number = unclosed ? lines.length : i + 1;
      if (blocks === 1 || state.kind === "text") {
        while (end < lines.length && !CLOSING.test(lines[end] as string)) end++;
        unclosed ||= end === lines.length;
      }
      const closed = !unclosed;
      if (blocks === 1) {
        if (state.kind !== "text" || above.hides) first = refused("not-visible");
        else if (!closed) first = refused("not-closed");
        else if (utf8ByteLength(description.slice(starts[i + 1], starts[end])) > TASK_CONTRACT_MAX_BYTES) {
          first = refused("too-large");
        } else first = { kind: "block", text: lines.slice(i + 1, end).join("\n") };
      }
      // Go on after the block, to see whether there is a second one.
      if (state.kind === "text" && closed) i = end;
      continue;
    }

    if (state.kind === "comment") {
      const end = line.indexOf("-->");
      if (line.slice(0, end === -1 ? undefined : end).includes("--!>")) above.unclear = true;
      if (end === -1) continue;
      const topLevel = state.indent === 0;
      state = text;
      above.readRaw(line, end + 3, () => topLevel);
      continue;
    }
    if (line.includes("$$")) above.unclear = true;
    if (state.kind === "html" && blank) state = text;
    if (blank) continue;

    if (LINE_COMMENT.test(line)) {
      if (state.kind === "html") above.unclear = true;
      else if (line.includes("-->", indent + 4)) above.readRaw(line, 0, () => indent === 0);
      else if (/^<!---?>|--!>/.test(line.slice(indent))) above.unclear = true;
      else state = { kind: "comment", indent };
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null) {
      // In an HTML block a fence is text, and in a paragraph it is a fence.
      if (state.kind === "html") above.unclear = true;
      const marks = fence[2] as string;
      state = { kind: "fence", char: marks[0] as string, length: marks.length, indent };
      continue;
    }
    if (BLOCK_TAG.test(line) && !(state.kind === "html" && state.certain)) {
      state = { kind: "html", indent, certain: true, opened: above.open.length };
    } else if (LINE_TAG.test(line) && state.kind === "text" && matchAt(AUTOLINK, line, indent) === null) {
      state = { kind: "html", indent, certain: false, opened: above.open.length };
    }
    if (state.kind === "html" && state.certain) {
      const { opened } = state;
      // An indented closing tag may be in a list's code, so it closes only what this same HTML block opened.
      above.readRaw(line, 0, (depth) => indent === 0 || depth >= opened);
    } else {
      above.readText(line, masked[i] as string | null, paragraph[i] as Paragraph, state.kind === "html");
    }
  }
  return blocks > 1 ? refused("several-blocks") : first;
}

/** Text in a block that a reviewer would not see as it is read: `\u` escapes, blank lines, long gaps, hidden characters. */
function hidesText(text: string): boolean {
  // An empty block hides nothing: it is no JSON.
  if (text === "") return false;
  for (const escape of text.matchAll(/\\[\s\S]/g)) if (escape[0] === "\\u") return true;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    run = text[i] === " " || text[i] === "\t" ? run + 1 : 0;
    if (run > MAX_BLANK_RUN) return true;
  }
  return text.split("\n").some((line) => BLANK.test(line) || hasHiddenChar(line.replaceAll("\t", "")));
}

export type DescriptionContract =
  | { kind: "none" }
  | { kind: "document"; document: TaskContractDocument }
  | { kind: "unusable"; problem: TaskContractProblem };

/** The task contract block of a pull request description, read whole or not at all. Never throws. */
export function readDescriptionContract(description: string): DescriptionContract {
  const found = findBlock(description);
  if (found.kind === "none") return found;
  if (found.kind === "refused") return { kind: "unusable", problem: found.problem };
  if (hidesText(found.text)) return { kind: "unusable", problem: { reason: "hidden-text" } };
  const parsed = parseTaskContract(found.text);
  return parsed.ok ? { kind: "document", document: parsed.document } : { kind: "unusable", problem: parsed.problem };
}
