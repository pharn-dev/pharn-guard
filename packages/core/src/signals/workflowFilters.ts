import type { PathFilterKind } from "./filterTotality.js";

// TI11's reader of the pull request path filters of a whole workflow file (`paths` and `paths-ignore` under
// `pull_request` and `pull_request_target`, with their line numbers). It is separate from the P13 reader of the
// self-modification rule because it needs line numbers and the entries of each filter, it honours `''` inside single
// quotes and a backslash-quote inside double quotes, it refuses a different set of shapes, and P13's reader is out of
// scope for this rule. It does not use `findComment` from `yamlLines.ts`, because that helper toggles on a double quote
// and the trigger rule of TI11 and the config reader keep using it unchanged.
//
// It walks the text once, left to right, line by line, with single-character tests and no regular expression that can
// backtrack over a line, so its cost is linear in the text. It never throws. It returns null (the copy is "not read in
// full") for any shape it cannot follow safely, and TI11 then judges the added lines alone.

/** The two triggers whose path filters TI11 reads. */
export type PullRequestTrigger = "pull_request" | "pull_request_target";

/** One `paths` or `paths-ignore` filter under a pull request trigger, with 1-based line numbers. */
export interface WorkflowPathFilter {
  kind: PathFilterKind;
  /** The line of the `paths` or `paths-ignore` key. */
  keyLine: number;
  /** The lines of its block-list items; empty for a flow list or a scalar value. */
  itemLines: number[];
  /** The entries, in order, with quotes removed. */
  entries: string[];
}

/** The filters of each pull request trigger, in file order. A trigger with no filter has an empty list. */
export type WorkflowFilters = Record<PullRequestTrigger, WorkflowPathFilter[]>;

const isWs = (ch: string | undefined) => ch === " " || ch === "\t";

function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i++) if (!isWs(line[i])) return false;
  return true;
}

/** Whether the rest of a line from `from` is blank or a comment (a `#` that follows a space or a tab). */
function tailOk(line: string, from: number): boolean {
  let i = from;
  while (isWs(line[i])) i++;
  if (i >= line.length) return true;
  return line[i] === "#" && i > from;
}

function trimWs(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWs(text[start])) start++;
  while (end > start && isWs(text[end - 1])) end--;
  return text.slice(start, end);
}

/** The state of one quoted scalar or flow collection, which may run over several lines. */
interface FlowState {
  depth: number;
  quote: "'" | '"' | null;
  /** The decoded text of the quoted scalar being read. */
  buf: string;
  /** The decoded text of the last quoted scalar read. */
  lastQuoted: string;
  afterQuote: boolean;
  atStart: boolean;
  /** Whether anything but white space stands between the outer brackets. */
  content: boolean;
  opener: string | null;
  /** The items of the outer collection. */
  items: string[];
  item: string;
  /** A `[` or `{` inside the outer collection. */
  nested: boolean;
  /** A `key: value` pair inside the outer collection. */
  pair: boolean;
}

function newFlow(): FlowState {
  return {
    depth: 0,
    quote: null,
    buf: "",
    lastQuoted: "",
    afterQuote: false,
    atStart: false,
    content: false,
    opener: null,
    items: [],
    item: "",
    nested: false,
    pair: false,
  };
}

function pushItem(st: FlowState): void {
  st.items.push(st.item.trim());
  st.item = "";
}

/**
 * Reads a quoted scalar or a flow collection from `pos` until it closes or the line ends. Returns the index after the
 * closing quote or bracket, the line's length when the line ends first (the state then carries on to the next line),
 * or null to refuse the copy. Quotes open only where a flow scalar starts, so a plain scalar such as `it's` or
 * `if [ -f x ]` never opens one.
 */
function scanFlow(line: string, pos: number, st: FlowState): number | null {
  const n = line.length;
  let i = pos;
  while (i < n) {
    const ch = line[i] as string;
    if (st.quote !== null) {
      if (st.quote === "'") {
        if (ch !== "'") {
          st.buf += ch;
          i++;
          continue;
        }
        if (line[i + 1] === "'") {
          st.buf += "'";
          i += 2;
          continue;
        }
      } else if (ch === "\\") {
        const next = line[i + 1];
        if (next !== undefined) st.buf += next === '"' ? '"' : ch + next;
        i += next === undefined ? 1 : 2;
        continue;
      } else if (ch !== '"') {
        st.buf += ch;
        i++;
        continue;
      }
      i++;
      st.lastQuoted = st.buf;
      st.buf = "";
      st.quote = null;
      if (st.depth === 0) return i;
      st.afterQuote = true;
      st.item = st.lastQuoted;
      continue;
    }
    let afterQuote = false;
    if (st.afterQuote) {
      if (isWs(ch)) {
        i++;
        continue;
      }
      if (ch === "#") return i === 0 || isWs(line[i - 1]) ? n : null;
      if (ch !== "," && ch !== "]" && ch !== "}" && ch !== ":") return null;
      st.afterQuote = false;
      afterQuote = true;
    }
    if (isWs(ch)) {
      if (st.depth === 1 && st.item !== "") st.item += ch;
      i++;
      continue;
    }
    if (ch === "#" && (i === 0 || isWs(line[i - 1]))) return n;
    if (ch === "[" || ch === "{") {
      if (st.depth === 0) st.opener = ch;
      else {
        st.nested = true;
        st.content = true;
      }
      st.depth++;
      st.atStart = true;
      i++;
      continue;
    }
    if (ch === "]" || ch === "}") {
      if (st.depth === 1 && st.content) pushItem(st);
      st.depth--;
      st.atStart = false;
      i++;
      if (st.depth === 0) return i;
      continue;
    }
    if (ch === ",") {
      if (st.depth === 1) {
        st.content = true;
        pushItem(st);
      }
      st.atStart = true;
      i++;
      continue;
    }
    if (ch === ":") {
      const next = line[i + 1];
      if (afterQuote || next === undefined || isWs(next)) {
        st.pair = true;
        st.content = true;
        st.item = "";
        st.atStart = true;
        i++;
        continue;
      }
    }
    if ((ch === "'" || ch === '"') && st.atStart) {
      st.quote = ch;
      st.buf = "";
      st.atStart = false;
      st.content = true;
      st.item = "";
      i++;
      continue;
    }
    if (st.atStart) {
      if (ch === "&" || ch === "*" || ch === "!") return null;
      st.atStart = false;
    }
    st.content = true;
    if (st.depth === 1) st.item += ch;
    i++;
  }
  return n;
}

type Val =
  | { t: "empty" }
  | { t: "scalar"; text: string; quoted: boolean; multi: boolean }
  | { t: "flow"; st: FlowState; closed: boolean }
  | { t: "block" };

interface Parsed {
  /** The columns of the leading `- ` markers. */
  dashes: number[];
  /** The column where the line's key or scalar starts, after the markers. */
  col: number;
  isKey: boolean;
  key: string;
  val: Val;
  /** A quoted scalar or flow collection that does not close on this line. */
  pending: FlowState | null;
}

/** Whether the text after a `|` or `>` is a block scalar header: indicators and an optional comment only. */
function isBlockHeader(rest: string): boolean {
  let i = 0;
  while (i < rest.length && "+-0123456789".includes(rest[i] as string)) i++;
  return i >= rest.length || (isWs(rest[i]) && tailOk(rest, i));
}

function scalar(text: string, quoted: boolean, multi = false): Val {
  return { t: "scalar", text, quoted, multi };
}

/** The value that starts at `from` on a line (after a key's colon), or null to refuse the copy. */
function parseValue(line: string, from: number): { val: Val; pending: FlowState | null } | null {
  let p = from;
  while (isWs(line[p])) p++;
  if (p >= line.length || line[p] === "#") return { val: { t: "empty" }, pending: null };
  const c = line[p] as string;
  if (c === "&" || c === "*" || c === "!") return null;
  if ((c === "|" || c === ">") && isBlockHeader(line.slice(p + 1))) return { val: { t: "block" }, pending: null };
  if (c === "[" || c === "{") {
    const st = newFlow();
    const k = scanFlow(line, p, st);
    if (k === null) return null;
    if (st.depth > 0 || st.quote !== null) return { val: { t: "flow", st, closed: false }, pending: st };
    return tailOk(line, k) ? { val: { t: "flow", st, closed: true }, pending: null } : null;
  }
  if (c === "'" || c === '"') {
    const st = newFlow();
    st.quote = c;
    const k = scanFlow(line, p + 1, st);
    if (k === null) return null;
    if (st.quote !== null) return { val: scalar("", true, true), pending: st };
    return tailOk(line, k) ? { val: scalar(st.lastQuoted, true), pending: null } : null;
  }
  let end = line.length;
  for (let k = p + 1; k < line.length; k++) {
    if (line[k] === "#" && isWs(line[k - 1])) {
      end = k;
      break;
    }
  }
  return { val: scalar(trimWs(line.slice(p, end)), false), pending: null };
}

/** The line's markers, then its key and value, or its scalar or flow item; null refuses the copy. */
function parseContent(line: string, from: number): Parsed | null {
  const n = line.length;
  const dashes: number[] = [];
  let pos = from;
  while (line[pos] === "-" && (pos + 1 >= n || isWs(line[pos + 1]))) {
    dashes.push(pos);
    pos++;
    while (isWs(line[pos])) pos++;
  }
  const base = { dashes, col: pos, pending: null };
  if (pos >= n || line[pos] === "#") return { ...base, isKey: false, key: "", val: { t: "empty" } };
  const c = line[pos] as string;
  if (c === "&" || c === "*" || c === "!") return null;
  if ((c === "|" || c === ">") && isBlockHeader(line.slice(pos + 1))) {
    return { ...base, isKey: false, key: "", val: { t: "block" } };
  }
  if (c === "[" || c === "{") {
    const st = newFlow();
    const k = scanFlow(line, pos, st);
    if (k === null) return null;
    if (st.depth > 0 || st.quote !== null) {
      return { ...base, isKey: false, key: "", val: { t: "flow", st, closed: false }, pending: st };
    }
    if (!tailOk(line, k)) return null;
    return { ...base, isKey: false, key: "", val: { t: "flow", st, closed: true } };
  }
  if (c === "'" || c === '"') {
    const st = newFlow();
    st.quote = c;
    const k = scanFlow(line, pos + 1, st);
    if (k === null) return null;
    if (st.quote !== null) return { ...base, isKey: false, key: "", val: scalar("", true, true), pending: st };
    let j = k;
    while (isWs(line[j])) j++;
    if (line[j] === ":" && (j + 1 >= n || isWs(line[j + 1]))) {
      if (c === '"' && line.slice(pos + 1, k - 1).includes("\\")) return null;
      const value = parseValue(line, j + 1);
      if (value === null) return null;
      return { ...base, isKey: true, key: st.lastQuoted, val: value.val, pending: value.pending };
    }
    if (!tailOk(line, k)) return null;
    return { ...base, isKey: false, key: "", val: scalar(st.lastQuoted, true) };
  }
  let end = n;
  for (let k = pos; k < n; k++) {
    const ch = line[k];
    if (ch === "#" && k > pos && isWs(line[k - 1])) {
      end = k;
      break;
    }
    if (ch === ":" && k > pos && (k + 1 >= n || isWs(line[k + 1]))) {
      const key = trimWs(line.slice(pos, k));
      if (key === "<<") return null;
      const value = parseValue(line, k + 1);
      if (value === null) return null;
      return { ...base, isKey: true, key, val: value.val, pending: value.pending };
    }
  }
  return { ...base, isKey: false, key: "", val: scalar(trimWs(line.slice(pos, end)), false) };
}

interface Frame {
  indent: number;
  kind: "key" | "dash";
  name: string;
  /** For a filter key: the record its block-list items belong to. */
  filter?: FilterRecord;
  /** The same for a `types`, `branches` or `branches-ignore` key. */
  event?: EventRecord;
}

/** The filters besides the path filters that decide which pull requests start a workflow. */
export type EventFilterKind = "types" | "branches" | "branches-ignore";

/** One `types`, `branches` or `branches-ignore` filter: its key line and entries, null when they are not read. */
export interface WorkflowEventFilter {
  kind: EventFilterKind;
  keyLine: number;
  entries: string[] | null;
}

export type WorkflowEventFilters = Record<PullRequestTrigger, WorkflowEventFilter[]>;

interface EventRecord extends WorkflowEventFilter {
  trigger: PullRequestTrigger;
  inline: boolean;
}

interface FilterRecord extends WorkflowPathFilter {
  trigger: PullRequestTrigger;
  /** The value stands on the key's line. */
  inline: boolean;
}

function pushFrames(stack: Frame[], parsed: Parsed): Frame | null {
  for (const column of parsed.dashes) {
    for (;;) {
      const top = stack[stack.length - 1];
      if (top === undefined || !(top.indent > column || (top.indent === column && top.kind === "dash"))) break;
      stack.pop();
    }
    stack.push({ indent: column, kind: "dash", name: "-" });
  }
  if (!parsed.isKey) return null;
  for (;;) {
    const top = stack[stack.length - 1];
    if (top === undefined || top.indent < parsed.col) break;
    stack.pop();
  }
  const frame: Frame = { indent: parsed.col, kind: "key", name: parsed.key };
  stack.push(frame);
  return frame;
}

const isTrigger = (name: string | undefined): name is PullRequestTrigger =>
  name === "pull_request" || name === "pull_request_target";
const isFilterKey = (name: string | undefined): name is PathFilterKind => name === "paths" || name === "paths-ignore";

const isEventFilterKey = (name: string | undefined): name is EventFilterKind =>
  name === "types" || name === "branches" || name === "branches-ignore";

/**
 * Records a line of a `types`, `branches` or `branches-ignore` filter under a pull request trigger (CORE-1607). It refuses
 * no copy: a value it does not follow leaves the filter with null entries.
 */
function readEventLine(
  stack: readonly Frame[],
  parsed: Parsed,
  lineNo: number,
  frame: Frame | null,
  events: EventRecord[],
): void {
  const { val } = parsed;
  const [, triggerFrame, filterFrame] = stack;
  if (triggerFrame?.kind !== "key" || !isTrigger(triggerFrame.name)) return;
  if (filterFrame?.kind !== "key" || !isEventFilterKey(filterFrame.name)) return;
  if (stack.length === 3 && frame === filterFrame) {
    let entries: string[] | null = null;
    if (val.t === "empty") entries = [];
    else if (val.t === "flow" && val.closed && val.st.opener === "[" && !val.st.nested && !val.st.pair)
      entries = val.st.items;
    else if (val.t === "scalar" && !val.multi) {
      if (!val.quoted && isNullScalar(val.text)) return;
      entries = [val.text];
    }
    const record: EventRecord = {
      trigger: triggerFrame.name,
      kind: filterFrame.name,
      keyLine: lineNo,
      entries,
      inline: val.t !== "empty",
    };
    filterFrame.event = record;
    events.push(record);
    return;
  }
  const record = filterFrame.event;
  if (record === undefined || record.entries === null) return;
  const item = stack.length === 4 && parsed.dashes.length === 1 && !parsed.isKey && val.t === "scalar" && !val.multi;
  if (item) record.entries.push(val.text);
  else record.entries = null;
}

function isNullScalar(text: string): boolean {
  return text === "~" || text === "null" || text === "Null" || text === "NULL";
}

/**
 * Applies the rules for a line under the root `on:` key. Returns false to refuse the copy; a filter key or a filter's
 * block-list item adds to `records`.
 */
function readOnLine(
  stack: Frame[],
  parsed: Parsed,
  lineNo: number,
  frame: Frame | null,
  records: FilterRecord[],
): boolean {
  const { val } = parsed;
  if (val.t === "flow" && !val.closed) return false;
  if (!parsed.isKey && parsed.dashes.length === 0) return false;
  const depth = stack.length;
  const triggerFrame = stack[1];
  const trigger = triggerFrame?.kind === "key" && isTrigger(triggerFrame.name) ? triggerFrame.name : null;
  const filterFrame = stack[2];
  const filterKind =
    trigger !== null && filterFrame?.kind === "key" && isFilterKey(filterFrame.name) ? filterFrame.name : null;

  if (parsed.isKey && depth <= 2 && val.t === "flow" && val.st.opener === "{" && val.st.content) return false;

  if (trigger !== null && filterKind !== null && depth >= 4) {
    // Below a filter only a single scalar block-list item is allowed: no mapping, no flow, no nested list.
    const item = depth === 4 && stack[3]?.kind === "dash" && parsed.dashes.length === 1 && !parsed.isKey;
    if (!item || val.t !== "scalar" || val.multi) return false;
    const record = filterFrame?.filter;
    if (record !== undefined) {
      record.itemLines.push(lineNo);
      record.entries.push(val.text);
    }
    return true;
  }

  if (trigger !== null && filterKind !== null && depth === 3 && parsed.isKey && frame !== null) {
    let record: FilterRecord;
    if (val.t === "flow") {
      if (val.st.opener !== "[" || val.st.nested || val.st.pair) return false;
      record = { trigger, kind: filterKind, keyLine: lineNo, itemLines: [], entries: val.st.items, inline: true };
    } else if (val.t === "block") {
      return false;
    } else if (val.t === "scalar") {
      if (val.multi) return false;
      if (!val.quoted && isNullScalar(val.text)) return true;
      record = { trigger, kind: filterKind, keyLine: lineNo, itemLines: [], entries: [val.text], inline: true };
    } else {
      record = { trigger, kind: filterKind, keyLine: lineNo, itemLines: [], entries: [], inline: false };
    }
    frame.filter = record;
    records.push(record);
  }
  return true;
}

/**
 * The pull request path filters of one workflow file, or null when the copy is not read in full: a shape the reader
 * does not follow (a character U+0085, U+2028 or U+2029, a carriage return that does not end a line, a tab in
 * indentation, an anchor, alias, tag or merge key, a second document, a root that is not a block mapping, a flow
 * collection or quoted scalar that never closes, text after a closed quoted scalar, and under `on:` a flow
 * collection that does not close on its line, a non-empty flow mapping as the value of `on:` or of a trigger, a filter
 * whose value is a mapping, a block scalar or holds a nested collection, and a line that is neither a key nor an item).
 *
 * A leading byte order mark is dropped, a line ending in CR LF is read like one ending in LF, comments are stripped
 * (a `#` at the start of the content or after a space or a tab, outside quotes) and spaces before a key's colon are
 * ignored, as GitHub reads them. A filter key repeated under one trigger gives one filter per copy. A filter with a
 * null value (`~`, `null`, or an empty value with no items) is no filter and is not listed.
 */
export function readWorkflowFilters(text: string): WorkflowFilters | null {
  const read = readFilterRecords(text);
  if (read === null) return null;
  const out: WorkflowFilters = { pull_request: [], pull_request_target: [] };
  for (const record of read.records) {
    if (!record.inline && record.itemLines.length === 0) continue;
    out[record.trigger].push({
      kind: record.kind,
      keyLine: record.keyLine,
      itemLines: record.itemLines,
      entries: record.entries,
    });
  }
  return out;
}

/**
 * The `types`, `branches` and `branches-ignore` filters of each pull request trigger, or null for a copy that
 * `readWorkflowFilters` refuses. A filter with a null or an empty value and no items is no filter and is not listed.
 */
export function readWorkflowEventFilters(text: string): WorkflowEventFilters | null {
  const read = readFilterRecords(text);
  if (read === null) return null;
  const out: WorkflowEventFilters = { pull_request: [], pull_request_target: [] };
  for (const { trigger, kind, keyLine, entries, inline } of read.events) {
    if (inline || entries === null || entries.length > 0) out[trigger].push({ kind, keyLine, entries });
  }
  return out;
}

function readFilterRecords(text: string): { records: FilterRecord[]; events: EventRecord[] } | null {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i);
    if (code === 0x85 || code === 0x2028 || code === 0x2029) return null;
    if (code === 0x0d && src.charCodeAt(i + 1) !== 0x0a) return null;
  }
  const lines = src.split("\n");
  const stack: Frame[] = [];
  const records: FilterRecord[] = [];
  const events: EventRecord[] = [];
  let pending: FlowState | null = null;
  let block: { parent: number; content: number | null } | null = null;
  let seen = false;

  for (let index = 0; index < lines.length; index++) {
    const lineNo = index + 1;
    let line = lines[index] as string;
    if (line.endsWith("\r")) line = line.slice(0, -1);

    if (pending !== null) {
      if (isBlank(line)) continue;
      if (!isWs(line[0])) return null;
      const k = scanFlow(line, 0, pending);
      if (k === null) return null;
      if (pending.depth === 0 && pending.quote === null) {
        if (!tailOk(line, k)) return null;
        pending = null;
      }
      continue;
    }

    if (block !== null) {
      if (isBlank(line)) continue;
      let spaces = 0;
      while (line[spaces] === " ") spaces++;
      if (block.content === null && spaces > block.parent) {
        block.content = spaces;
        continue;
      }
      if (block.content !== null && spaces >= block.content) continue;
      block = null;
    }

    let indent = 0;
    while (isWs(line[indent])) indent++;
    if (indent >= line.length || line[indent] === "#") continue;
    for (let k = 0; k < indent; k++) if (line[k] === "\t") return null;

    if (indent === 0 && (line.startsWith("---") || line.startsWith("...")) && (line.length === 3 || isWs(line[3]))) {
      if (seen || line.startsWith("...") || !tailOk(line, 3)) return null;
      continue;
    }
    if (!seen) {
      if (indent !== 0) return null;
      seen = true;
    }

    const parsed = parseContent(line, indent);
    if (parsed === null) return null;
    if (indent === 0 && (parsed.dashes.length > 0 || !parsed.isKey)) return null;
    const frame = pushFrames(stack, parsed);
    const root = stack[0];
    if (root?.kind === "key" && root.name === "on") {
      if (!readOnLine(stack, parsed, lineNo, frame, records)) return null;
      readEventLine(stack, parsed, lineNo, frame, events);
    }
    if (parsed.pending !== null) pending = parsed.pending;
    if (parsed.val.t === "block") {
      const parent =
        parsed.isKey || parsed.dashes.length === 0 ? parsed.col : (parsed.dashes[parsed.dashes.length - 1] as number);
      block = { parent, content: null };
    }
  }
  if (pending !== null) return null;
  return { records, events };
}
