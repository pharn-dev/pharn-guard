import { utf8ByteLength } from "../text.js";
import { hasHiddenChar, parseTaskContract } from "./parse.js";
import { TASK_CONTRACT_MAX_BYTES, type TaskContractDocument, type TaskContractProblem } from "./types.js";

/**
 * Finds the task contract block in a pull request description: one fenced code block whose opening line is exactly three
 * backticks and `pharn-task-contract`. A reviewer has to be able to see what is read, and the author writes the whole
 * description, so this is not a Markdown parser. It believes only what cannot be misread, which starts at the first
 * column: a code fence, an HTML comment and a raw HTML block there are GitHub's too, whatever stands above them. All other
 * text is read as if every tag in it were real, and a tag that could fold, hide or swallow what follows refuses the block.
 * A refusal costs the author one edit (the block goes first, where nothing is above it); a wrong guess would let a folded
 * block pass for one a reviewer saw.
 */

/** A longer description is refused unread; GitHub's own limit is 65,536 characters. */
const MAX_DESCRIPTION_UNITS = 262_144;
/** The longest run of white space in a line of a block: a longer one can push text out of a reviewer's view. */
const LONG_GAP = /[^\S\n\r]{41}/u;
/** White space that `\s` does not know: the Braille blank. */
const BRAILLE_BLANK = /\u2800/g;

/**
 * GitHub drops the rest of a description below about 256 nested elements. Each limit is far over an ordinary description,
 * and together they stay under that (an emphasis takes two marks, and a list is two elements a level).
 */
const MAX_RAW_DEPTH = 20;
const MAX_TEXT_TAGS = 50;
const MAX_CONTAINERS = 30;
const MAX_EMPHASIS_MARKS = 200;

const OPENING = /^```pharn-task-contract *$/;
const CLOSING = /^``` *$/;
/** A fence with the block's name that is no block: indented, in a list or a quote, of other marks or in another case. */
const LOOKALIKE = /^[ \t>*+\-0-9.)]*(?:`{3,}|~{3,})[ \t]*pharn-task-contract\b/i;
const BLANK = /^[ \t]*$/;
/** A fence indented by 1 to 3 spaces: at the top level or in a list, which end at different lines. */
const INDENTED_FENCE = /^( {1,3})(`{3,}(?=[^`]*$)|~{3,})/;
/** A code fence at the first column: 3 or more backticks (none in the info string) or tildes. */
const FENCE = /^(`{3,}(?=[^`]*$)|~{3,})/;
/** A line that can begin a raw HTML block, which lasts to the next blank line. */
const LINE_TAG = /^ {0,3}<\/?[A-Za-z]/;
/** Elements that begin a raw HTML block on any line, also inside a paragraph (CommonMark's sixth kind), that we allow. */
const BLOCK_TAG =
  /^<\/?(?:blockquote|caption|center|dd|details|div|dl|dt|figcaption|figure|h[1-6]|li|ol|p|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[ \t>]|\/>|$)/i;

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));

/** Inline elements that only change how text looks. In text each has to be closed again, by a tag that surely is one. */
const INLINE = names(
  "a abbr b big cite code del dfn em i ins kbd mark q s samp small span strike strong sub sup time tt u var",
);
const VOID = names("br hr img source wbr");
/** The ones of them a browser closes across paragraphs; of the others it ignores a closing tag in a later one. */
const FORMATTING = names("a b big code em i s small strike strong tt u");
/** Block elements for a raw HTML block, where the tags are certain and have to nest. */
const RAW = names(
  "blockquote caption center dd details div dl dt figcaption figure h1 h2 h3 h4 h5 h6 li ol p picture summary table " +
    "tbody td tfoot th thead tr ul",
);
/**
 * Every other name of an HTML element, old ones too: each can hide, fold or swallow text, or change what a later tag does.
 * A name in none of these lists is no element (`Promise<string>`, `<version>`): GitHub drops the tag and shows the rest.
 */
const OTHER_ELEMENTS = names(
  "acronym address applet area article aside audio base basefont bdi bdo bgsound blink body button canvas col colgroup " +
    "data datalist dialog dir embed fieldset font footer form frame frameset head header hgroup html iframe image input " +
    "isindex keygen label legend link listing main map marquee math menu menuitem meta meter multicol nav nextid noembed nobr " +
    "noframes noscript object optgroup option output param plaintext portal pre progress rb rbc rp rt rtc ruby script " +
    "search section select selectedcontent shadow slot spacer style svg template textarea title track video xmp",
);

/** A tag as CommonMark spells one, with attribute values that hold no `<`, `>` or backtick, on one line. */
const TAG =
  /<([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"<>`]*"|'[^'<>`]*'|[^\s"'=<>`]+))?)*[ \t]*\/?>/y;
const CLOSING_TAG = /<\/([A-Za-z][A-Za-z0-9-]*)[ \t]*>/y;
/**
 * What could still be a tag, though not one of the two above: with other text in its attribute values, or not at its end
 * where the line is. In text a tag may go on over the next lines.
 */
const ODD_TAG =
  /<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[ \t]*(?:(?<=[ \t])[A-Za-z_:][\w.:-]*[ \t]*=[ \t]*(?:"[^"]*|'[^']*)?)?(\/?>|$)/y;
/** The name after `<` or `</`, as far as it can be an element's. */
const TAG_NAME = /<(\/?)([A-Za-z][A-Za-z0-9-]*)/y;
/** An attribute that can hide an element. */
const HIDING_ATTRIBUTE = /[ \t](?:hidden|style|popover|inert|class)\b/i;
/** `<https://…>` or `<name@host>`: a link in text, and in raw HTML an unknown tag. */
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>`"']*|[\w.+-]+@[\w.-]+)>/y;
/** A comment that is one everywhere: whole on its line, and with nothing in it that ends it early or makes it text. */
const PLAIN_COMMENT = /<!--(?!-?>)(?:(?!--)[^<>])*-->/y;

/** A comment on one line of raw HTML, which a browser ends at the first `-->` or `--!>`. */
const RAW_COMMENT = /<!--(?!-?>)(?:(?!--!?>)[^\n])*-->/y;

/**
 * Text that can make a backtick mean something else than a code span's edge: an escape, a formula, a table cell, or a link
 * target or link label that holds the backtick itself. `breaksSpan` also looks for the two kinds below.
 */
const SPAN_BREAKER = /[\\$|]|\]:|\]\((?![^\s()`<>"']*\))|\]\[(?![^\]`]*\])/;
/** A footnote label up to its `]`, which is missing where a backtick or the line's end comes first. */
const FOOTNOTE_LABEL = /\[\^[^\]`]*(\]?)/g;
/** A bare URL, and the backtick it runs into, if any. */
const BARE_URL = /(?::\/\/|www\.|mailto:|xmpp:)[^ \t<`]*(`?)/gi;
/** An emphasis mark; a `_` inside a word is none. */
const EMPHASIS_MARK = /[*~]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g;

/**
 * An emphasis that is one by itself: marks that can only open, plain text, and the same marks where they can only close. It
 * is a level deep and leaves nothing open. Next to white space of any kind a mark neither opens nor closes. The second
 * form is for a line whose code spans are blanked: a backtick there is a whole span.
 */
const WHOLE_EMPHASIS = /(?<=^|[ \t|(])(\*{1,3}|__?|~~)(?!\s)[^*_~`\\[\]<>|]*[^\s*_~`\\[\]<>|]\1(?=$|[ \t|.,:;)!?])/g;
const WHOLE_EMPHASIS_WITH_SPANS =
  /(?<=^|[ \t|(])(\*{1,3}|__?|~~)(?!\s)[^*_~\\[\]<>|]*[^\s*_~\\[\]<>|]\1(?=$|[ \t|.,:;)!?])/g;
/** A line that begins with a tag, in a list, a quote or a footnote too: GitHub may read the run it is in as raw HTML. */
const RAW_START = /^[ \t>*+\-0-9.)]*(?:\[\^[^\]]*\]:[ \t]*)?<[/A-Za-z!?]/;
/** The block's opening line behind an indent, list markers or quote marks. */
const NESTED_OPENING = /^([ \t>*+\-0-9.)]+)```pharn-task-contract *$/;
/** A list marker in what stands before a fence. */
const LIST_MARKER = /(?:^|[ \t>])(?:[-+*]|[0-9]{1,9}[.)])[ \t]/;
/** A line that begins a list item at the top level. */
const LIST_ITEM = /^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?:[ \t]|$)/;
/** The name of the document type as a contract spells it. */
const CONTRACT_TYPE = /["']task-contract\.v1["']/;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** Whether the text can change what a backtick means. Each pattern takes the text it looked at along, so this is linear. */
function breaksSpan(text: string): boolean {
  if (SPAN_BREAKER.test(text)) return true;
  for (const label of text.matchAll(FOOTNOTE_LABEL)) if (label[1] === "") return true;
  for (const url of text.matchAll(BARE_URL)) if (url[1] !== "") return true;
  return false;
}

/** The line as a reviewer sees it: without the characters that do not show. */
function visibleText(line: string): string {
  if (!hasHiddenChar(line)) return line;
  return Array.from(line, (char) => (char === "\t" || !hasHiddenChar(char) ? char : "")).join("");
}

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

interface TextLine {
  /** The line as its tags are to be read: code spans that are certain are blanked. */
  text: string;
  /** Every backtick of `text` belongs to a whole code span. */
  certain: boolean;
  /** The first line of the paragraph the line is in. */
  run: number;
  /** No backtick and nothing else in the paragraph can turn a tag into text, so a closing tag here is one. */
  plain: boolean;
  /** The paragraph may be raw HTML, where an unfinished tag takes the text after it along, over blank lines too. */
  mayBeRaw: boolean;
  /** A later line of the paragraph holds a `>`, so a tag that is cut off here could end there. */
  tagCanEndBelow: boolean;
}

/**
 * The lines as text. In a run of non-blank lines (never less than a paragraph of GitHub's) whose code spans are certain,
 * the spans are blanked: every backtick run pairs on its own line, no text can take a backtick away, and nothing outside
 * the spans could be a tag, whose attributes would. Any other run stays as it is, spans included.
 */
function textLines(lines: readonly string[]): TextLine[] {
  const out: TextLine[] = [];
  for (let i = 0; i < lines.length; ) {
    let end = i;
    const masked: string[] = [];
    let certain = true;
    let plain = true;
    let mayBeRaw = false;
    let lastEnd = -1;
    while (end < lines.length && !BLANK.test(lines[end] as string)) {
      const line = lines[end] as string;
      const mask = maskCodeSpans(line);
      // What stands inside a span breaks none, but a `|` there still ends a table's cell.
      if (mask === null || line.includes("|") || breaksSpan(mask) || /<[A-Za-z/!?]/.test(mask)) certain = false;
      if (line.includes("`") || breaksSpan(line)) plain = false;
      if (RAW_START.test(line) && matchAt(AUTOLINK, line, line.indexOf("<")) === null) mayBeRaw = true;
      if (line.includes(">")) lastEnd = end;
      masked.push(mask ?? line);
      end++;
    }
    for (let k = i; k < end; k++) {
      out.push({
        text: (certain ? masked[k - i] : lines[k]) as string,
        certain,
        run: i,
        plain,
        mayBeRaw,
        tagCanEndBelow: lastEnd > k,
      });
    }
    if (end < lines.length)
      out.push({ text: "", certain: true, run: end, plain: true, mayBeRaw: false, tagCanEndBelow: false });
    i = end + 1;
  }
  return out;
}

/**
 * The end of `</name>` when an element opened before `from` holds only simple text and images up to it on its line, so
 * that GitHub reads both tags or neither; else null.
 */
function simplePairEnd(line: string, from: number, name: string): number | null {
  let between = "";
  for (let i = from; ; ) {
    const at = line.indexOf("<", i);
    if (at === -1) return null;
    // A space stands for an image, so that text on both sides of it does not read as one.
    between += `${line.slice(i, at)} `;
    const inner = matchAt(TAG, line, at);
    if (inner !== null && VOID.has((inner[1] as string).toLowerCase())) {
      i = at + inner[0].length;
      continue;
    }
    const closing = matchAt(CLOSING_TAG, line, at);
    if (closing === null || (closing[1] as string).toLowerCase() !== name) return null;
    return /[>`]/.test(between) || breaksSpan(between) ? null : at + closing[0].length;
  }
}

/** The most lists and quotes a line can stand in, from what is left of its text. */
function containersOf(line: string): number {
  const prefix = (/^[ \t>*+\-0-9.)]*/.exec(line) as RegExpExecArray)[0];
  const spaces = prefix.replace(/[^ ]/g, "").length + 4 * prefix.replace(/[^\t]/g, "").length;
  return prefix.replace(/[^>]/g, "").length + (prefix.match(/[-+*.)][ \t]/g)?.length ?? 0) + spaces / 2;
}

type State =
  | { kind: "text" }
  | { kind: "fence"; char: string; length: number }
  | { kind: "comment" }
  /** A raw HTML block that began at the first column. */
  | { kind: "raw" };

/** What the text above a block can still do to it. */
class Above {
  /** Something above could hide the block, or we cannot tell. */
  unclear = false;
  /** The open elements of raw HTML blocks, which have to nest. */
  private readonly raw: string[] = [];
  /** The inline elements opened in text and not closed yet, innermost last, with where they were opened. */
  private readonly inline: { name: string; line: number; run: number; rawTags: number }[] = [];
  /** How many elements raw HTML blocks have opened and closed so far. */
  private rawTags = 0;
  /** Tags GitHub may leave open one inside the other, and what only looks like one: this bounds the work too. */
  private textTags = 0;
  private emphasisMarks = 0;

  get hides(): boolean {
    return this.unclear || this.raw.length > 0 || this.inline.length > 0;
  }

  /** A blank line or a new list item at the top: emphasis does not reach over it. */
  endInline(): void {
    this.emphasisMarks = 0;
  }

  /** Reads the rest of a raw HTML line: every tag is real, and closes only the innermost open element. */
  readRaw(line: string, from: number): void {
    for (let i = line.indexOf("<", from); i !== -1 && !this.unclear; i = line.indexOf("<", i)) {
      const skipped = matchAt(RAW_COMMENT, line, i) ?? matchAt(AUTOLINK, line, i);
      if (skipped !== null) {
        i += skipped[0].length;
        continue;
      }
      const tag = matchAt(TAG, line, i) ?? matchAt(CLOSING_TAG, line, i);
      if (tag === null) {
        if (/[A-Za-z/!?]/.test(line[i + 1] ?? "")) this.unclear = true;
        i++;
        continue;
      }
      const name = (tag[1] as string).toLowerCase();
      const closes = line[i + 1] === "/";
      if (OTHER_ELEMENTS.has(name) || name.includes("-")) this.unclear = true;
      else if (!RAW.has(name) && !INLINE.has(name)) {
        // A void element holds nothing. An unknown one is dropped, and ends with the element around it.
        if (!VOID.has(name) && !closes) this.countTextTag();
      } else if (closes) {
        this.rawTags++;
        // With nothing open, a stray closing tag hides nothing.
        if (this.raw.length > 0 && this.raw.pop() !== name) this.unclear = true;
      } else {
        // `/>` closes nothing in HTML, so `<details/>` stays open.
        this.rawTags++;
        this.raw.push(name);
        if (this.raw.length > MAX_RAW_DEPTH) this.unclear = true;
      }
      i += tag[0].length;
    }
  }

  /**
   * Reads a line of any other text. GitHub may read a tag here or show it as text (in a list's code, a link, a table, an
   * escape), so only a tag for which that makes no difference is let through: one of an inline element, or of none.
   */
  readText({ text: line, certain, run, plain, mayBeRaw, tagCanEndBelow }: TextLine, number: number): void {
    if (containersOf(line) > MAX_CONTAINERS) this.unclear = true;
    this.emphasisMarks +=
      line.replace(certain ? WHOLE_EMPHASIS_WITH_SPANS : WHOLE_EMPHASIS, "").match(EMPHASIS_MARK)?.length ?? 0;
    if (this.emphasisMarks > MAX_EMPHASIS_MARKS) this.unclear = true;
    for (let i = line.indexOf("<"); i !== -1 && !this.unclear; i = line.indexOf("<", i)) {
      const skipped = matchAt(PLAIN_COMMENT, line, i) ?? matchAt(AUTOLINK, line, i);
      if (skipped !== null) {
        i += skipped[0].length;
        continue;
      }
      const found = matchAt(TAG_NAME, line, i);
      if (found === null) {
        if (/[!?/]/.test(line[i + 1] ?? "")) this.unclear = true;
        i++;
        continue;
      }
      const name = (found[2] as string).toLowerCase();
      const closes = found[1] === "/";
      if (matchAt(TAG, line, i) === null && matchAt(CLOSING_TAG, line, i) === null) {
        if (closes) this.countTextTag();
        // The white space after the name can be of a kind only GitHub counts as one, so it takes any for the start of an
        // attribute, whose value could hold the text up to a later `>`.
        const rest = line.slice(i + found[0].length);
        const goesOn = /^(?:\s|$)/.test(rest) && (tagCanEndBelow || (rest.includes(">") && rest.includes("=")));
        const odd = matchAt(ODD_TAG, line, i);
        if (mayBeRaw || goesOn || (odd !== null && (odd[1] !== "" || tagCanEndBelow))) this.unclear = true;
      }
      // `<T,U>` and `<string[]>` are no tag in text, and in HTML a name of no element.
      const known = /[\s/>]/.test(line[i + found[0].length] ?? " ");
      if (known && (RAW.has(name) || OTHER_ELEMENTS.has(name) || name.includes("-"))) this.unclear = true;
      else if (known && (INLINE.has(name) || VOID.has(name))) {
        // Whole on its line: the rest of one that is not could take the text after it along.
        const tag = matchAt(closes ? CLOSING_TAG : TAG, line, i);
        if (tag === null || HIDING_ATTRIBUTE.test(tag[0])) this.unclear = true;
        else {
          i += tag[0].length;
          if (VOID.has(name)) continue;
          if (closes)
            this.closeInline(
              name,
              number,
              run,
              plain && /^[^ \t>*+\-0-9]/.test(line) ? "plain" : plain ? "line" : "no",
            );
          else {
            const end = simplePairEnd(line, i, name);
            if (end === null) {
              this.inline.push({ name, line: number, run, rawTags: this.rawTags });
              this.countTextTag();
            } else i = end;
          }
          continue;
        }
      } else if (!closes) this.countTextTag();
      i += found[0].length;
    }
  }

  /**
   * Closes the innermost inline element of the name. GitHub shows some closing tags as text, and the element then stays
   * open: `plain` is a line that rules that out, and `line` one where it holds for both tags of the line or for neither.
   */
  private closeInline(name: string, line: number, run: number, sure: "plain" | "line" | "no"): void {
    const at = this.inline.findLastIndex((open) => open.name === name);
    // Nothing of the name is open: a stray closing tag hides nothing.
    if (at === -1) return;
    const open = this.inline[at] as { line: number; run: number; rawTags: number };
    // A closing tag does not reach out of an HTML table's cell, or into another element of a raw HTML block.
    const reaches = open.rawTags === this.rawTags && (open.run === run || FORMATTING.has(name));
    if (reaches && (sure === "plain" || (sure === "line" && open.line === line))) this.inline.splice(at, 1);
    else this.unclear = true;
  }

  private countTextTag(): void {
    if (++this.textTags > MAX_TEXT_TAGS) this.unclear = true;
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

  const readable = textLines(lines);
  const above = new Above();
  const text: State = { kind: "text" };
  let state: State = text;
  /** The lines since the last blank one may be a raw HTML block, in which a fence is text and a comment ends nowhere. */
  let mayBeRaw = false;
  /** An indented fence that may be open. Its text is read like any other; what counts is where it ends. */
  let indented: { char: string; length: number; indent: number } | undefined;
  let blocks = 0;
  let lookalikes = 0;
  /** A block in a list or a quote: refused where no other is found, so that its author hears of it. */
  let nested = false;
  /** The line may be in a list item that began above. */
  let inList = false;
  let afterBlank = true;
  let unclosed = false;
  let first: FoundBlock = { kind: "none" };
  // GitHub reads past a byte order mark, so the first line could be a fence or a tag at the first column.
  if (/^\uFEFF|\0/.test(description)) above.unclear = true;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const blank = BLANK.test(line);

    if (!OPENING.test(line)) {
      // As it is written too: without its hidden characters, a name can run into the text behind it.
      if ([line, visibleText(line)].some((text) => LOOKALIKE.test(text) || CONTRACT_TYPE.test(text))) lookalikes++;
    }
    if (state.kind === "fence") {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === state.char && closing.length >= state.length) state = text;
      continue;
    }
    // A line further left ends a list with the fence in it, and does not end a fence at the top level.
    const indent = (/^ */.exec(line) as RegExpExecArray)[0].length;
    if (LIST_ITEM.test(line)) inList = true;
    // Only after a blank line: without one, text at the first column can still belong to the item's paragraph.
    else if (afterBlank && /^[^ \t]/.test(line)) inList = false;
    afterBlank = blank;
    // In a fence that may be open the line is that fence's text.
    const before = indented === undefined ? NESTED_OPENING.exec(line)?.[1] : undefined;
    if (before !== undefined) nested ||= before.includes(">") || LIST_MARKER.test(before) || inList;
    if (indented !== undefined && !blank && indent < indented.indent) above.unclear = true;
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
        if (state.kind !== "text" || mayBeRaw || above.hides) first = refused("not-visible");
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
      // A browser also ends a comment at `--!>`.
      if (line.slice(0, end === -1 ? undefined : end).includes("--!>")) above.unclear = true;
      if (end === -1) continue;
      state = text;
      above.readRaw(line, end + 3);
      continue;
    }
    if (blank) {
      if (state.kind === "raw") state = text;
      mayBeRaw = false;
      above.endInline();
      continue;
    }
    if (state.kind === "text" && line.startsWith("<!--")) {
      if (line.includes("-->", 4)) above.readRaw(line, 0);
      else if (mayBeRaw || /^<!---?>/.test(line) || line.includes("--!>")) above.unclear = true;
      else state = { kind: "comment" };
      continue;
    }
    const fence = FENCE.exec(line)?.[1];
    if (fence !== undefined) {
      if (state.kind === "raw" || mayBeRaw) above.unclear = true;
      state = { kind: "fence", char: fence[0] as string, length: fence.length };
      continue;
    }
    if (BLOCK_TAG.test(line)) state = { kind: "raw" };
    if (state.kind === "raw") {
      above.readRaw(line, 0);
      continue;
    }
    const marks = INDENTED_FENCE.exec(line);
    if (indented !== undefined) {
      const closing = /^ *(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (closing?.[0] === indented.char && closing.length >= indented.length) {
        // Too far right to end one at the top level, and not too far for one in a list.
        if (indent > 3) above.unclear = true;
        indented = undefined;
      }
    } else if (marks !== null) {
      const fence = marks[2] as string;
      if (mayBeRaw) above.unclear = true;
      indented = { char: fence[0] as string, length: fence.length, indent };
    }
    if (LINE_TAG.test(line) && matchAt(AUTOLINK, line, line.indexOf("<")) === null) mayBeRaw = true;
    if (/^[-+*][ \t]+[^ \t]/.test(line)) above.endInline();
    above.readText(readable[i] as TextLine, i);
  }
  if (blocks === 0 && nested) return refused("nested");
  // One that looks the same to a reviewer may say something else.
  return blocks > 1 || (first.kind === "block" && lookalikes > 0) ? refused("several-blocks") : first;
}

/** Text in a block that a reviewer would not see as it is read: `\u` escapes, blank lines, long gaps, hidden characters. */
function hidesText(text: string): boolean {
  // An empty block hides nothing: it is no JSON.
  if (text === "") return false;
  for (const pair of text.matchAll(/\\[\s\S]/g)) if (pair[0] === "\\u") return true;
  if (LONG_GAP.test(text.replace(BRAILLE_BLANK, " "))) return true;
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
