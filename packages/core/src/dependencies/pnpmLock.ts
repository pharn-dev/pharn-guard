import { INSTALLED_SECTIONS } from "./npmLock.js";
import { pnpmOverrideParent, pnpmTarget } from "./npmManifest.js";
import { appliedOverride, catalogTarget, isCatalogSpec } from "./pnpmCatalogs.js";
import { CRATES_URL, isToolKey, toolArchive } from "./pnpmTools.js";
import { GITHUB_REGISTRY_URL, isWorkspacePath, JSR_REGISTRY_URL, npmAliasTarget, sourceOfResolved } from "./specs.js";
import type {
  LockArtifact,
  LockEntry,
  LockSource,
  ManifestDependency,
  ParentOverride,
  ParsedLockfile,
  SwappedDependency,
} from "./types.js";

/** One key of the block-YAML tree: its scalar value as written (unquoted), its line, and its children. */
export interface YamlNode {
  value: string;
  line: number;
  children: Map<string, YamlNode> | null;
  /**
   * The items of a block sequence under the key, in order; absent when there is none. Empty for one at the indentation of
   * its key, which YAML allows and pnpm never writes: it is noted, not read.
   */
  items?: YamlNode[];
}

/** What the one-character escapes of a double-quoted YAML scalar stand for; JSON has only some of them. */
const ESCAPES: ReadonlyMap<string, string> = new Map([
  ["0", "\0"],
  ["a", "\x07"],
  ["b", "\b"],
  ["t", "\t"],
  ["\t", "\t"],
  ["n", "\n"],
  ["v", "\v"],
  ["f", "\f"],
  ["r", "\r"],
  ["e", "\x1b"],
  [" ", " "],
  ['"', '"'],
  ["/", "/"],
  ["\\", "\\"],
  ["N", "\x85"],
  ["_", "\xa0"],
  ["L", "\u2028"],
  ["P", "\u2029"],
]);

/** The text between the quotes of a double-quoted scalar with its escapes decoded; null when one is not a YAML escape. */
function decodeEscapes(text: string): string | null {
  if (!text.includes("\\")) return text;
  let known = true;
  const decoded = text.replace(
    /\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|(.?))/gs,
    (_escape, x?: string, u?: string, long?: string, letter?: string) => {
      const hex = x ?? u ?? long;
      const code = hex === undefined ? 0 : Number.parseInt(hex, 16);
      const out =
        hex === undefined ? ESCAPES.get(letter ?? "") : code > 0x10ffff ? undefined : String.fromCodePoint(code);
      if (out === undefined) known = false;
      return out ?? "";
    },
  );
  return known ? decoded : null;
}

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t";

/**
 * `text` without the spaces and tabs around it. `trim()` would also cut what YAML keeps as text, such as a no-break space
 * or U+FEFF: `link:packages/ui` and the same path with one after it are two directories to pnpm.
 */
function trimBlanks(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isBlank(text[start])) start++;
  while (end > start && isBlank(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * A scalar without one pair of surrounding quotes: `''` in a single-quoted one is `'`; a double-quoted one has its YAML
 * escapes decoded, or is kept as written when it holds one YAML does not have.
 */
export function unquoteScalar(text: string): string {
  const value = trimBlanks(text);
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    const inner = value.slice(1, -1);
    return decodeEscapes(inner) ?? inner;
  }
  return value;
}

/** The index of the quote that closes the one at `open`, or -1. */
function closingQuote(text: string, open: number): number {
  const quote = text[open];
  if (quote === "'") {
    let i = text.indexOf("'", open + 1);
    while (i !== -1 && text[i + 1] === "'") i = text.indexOf("'", i + 2);
    return i;
  }
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/** Where a comment starts in `text` (the `#` of the first ` #` or `\t#`), or the text's length when none does. */
function commentAt(text: string): number {
  const space = text.indexOf(" #");
  const tab = text.indexOf("\t#");
  if (space === -1) return tab === -1 ? text.length : tab + 1;
  return tab === -1 || space < tab ? space + 1 : tab + 1;
}

/** Whether `text` holds a colon followed by a space, a tab or its end (a mapping indicator, in a plain scalar). */
function hasMappingColon(text: string): boolean {
  return text.includes(": ") || text.includes(":\t") || text.endsWith(":");
}

/**
 * `key: value` of one line's content (no indent): the key unquoted and trimmed, and the value as written after the colon
 * and the spaces or tabs that follow it, or null. A plain key ends at the first colon followed by a space, a tab or the
 * end of the line, and may have spaces or tabs before that colon (`resolution :`); a quoted key may too. A `#` after a
 * space or a tab before any such colon starts a comment, so the line has no key.
 */
export function splitKey(content: string): { key: string; value: string } | null {
  if (content.startsWith('"') || content.startsWith("'")) {
    const end = closingQuote(content, 0);
    if (end === -1) return null;
    let colon = end + 1;
    while (isBlank(content[colon])) colon++;
    if (content[colon] !== ":") return null;
    return { key: unquoteScalar(content.slice(0, end + 1)), value: trimBlanks(content.slice(colon + 1)) };
  }
  const comment = commentAt(content);
  for (let i = content.indexOf(":"); i !== -1 && i < comment; i = content.indexOf(":", i + 1)) {
    if (i + 1 === content.length || isBlank(content[i + 1])) {
      const key = trimBlanks(content.slice(0, i));
      return key === "" ? null : { key, value: trimBlanks(content.slice(i + 1)) };
    }
  }
  return null;
}

/**
 * What starts a YAML anchor (`&`), alias (`*`), tag (`!`) or block scalar (`|`, `>`), or is a reserved or directive
 * indicator (`@`, a backtick, `%`). pnpm writes none of them at the start of a key or a value: a lockfile that has one
 * was edited by hand, and the reader does not resolve it, so the file is unparsable.
 */
const NOT_WRITTEN = new Set(["*", "&", "!", "|", ">", "%", "@", "`"]);

/**
 * Whether a key, as written, is one the reader takes as it is: not empty, no indicator, no `?`, no escape YAML does not
 * have. However it is quoted, not a `<<` merge key and not `__proto__`: both put fields into a mapping that its own lines
 * do not show (pnpm 9 and 10 copy a package's fields by assignment, which sets the prototype), and pnpm writes neither.
 */
function keyAllowed(written: string, key: string): boolean {
  if (key === "<<" || key === "__proto__") return false;
  if (written.startsWith("'")) return true;
  if (written.startsWith('"')) return decodeEscapes(written.slice(1, closingQuote(written, 0))) !== null;
  const first = key[0] as string;
  return !NOT_WRITTEN.has(first) && first !== "?" && first !== "{" && first !== "[";
}

/** The longest key js-yaml writes on the line of its value; a longer one it writes as `? key`. */
const MAX_INLINE_KEY = 1024;

/**
 * The key of a `? key` line (`written` is what follows the `?`), or null. js-yaml writes that form for one scalar longer
 * than `MAX_INLINE_KEY` and nothing else on the line. A list or a mapping can be such a key too, and js-yaml turns it
 * into text (`? - a` is the key `a`), so anything pnpm does not write there is refused.
 */
function explicitKey(written: string): string | null {
  if (written.length <= MAX_INLINE_KEY || (/^[-?]/.test(written) && isBlank(written[1]))) return null;
  const value = blockValue(written, 0);
  if (value === null || !value.closed || value.children !== null || written.startsWith("[")) return null;
  const quoted = written.startsWith("'") || written.startsWith('"');
  const end = quoted ? closingQuote(written, 0) + 1 : value.value.length;
  return end === written.length && keyAllowed(written, value.value) ? value.value : null;
}

/** Whether `text` from `from` on is empty or a comment (a `#` after a space or a tab). */
function restIsComment(text: string, from: number): boolean {
  let i = from;
  while (isBlank(text[i])) i++;
  return i === text.length || (i > from && text[i] === "#");
}

const CLOSER: Readonly<Record<string, string>> = { "{": "}", "[": "]" };

/**
 * The flow collection (`{…}` or `[…]`) that `text` starts with, on one line: the index after its closing bracket, with
 * the positions of its top-level commas pushed to `commas`; -1 when it is not closed on the line, its brackets do not
 * match, a quote in it is not closed, a comment cuts it, a scalar in it starts with an anchor, alias, tag or block
 * scalar indicator, or a bracket or comma directly follows a plain scalar's `:` (it ends the scalar, so `a:{b: c}` is
 * the key `a`, which pnpm never writes without a space). One pass.
 */
function scanFlow(text: string, commas: number[]): number {
  const open: string[] = [];
  let scalarStart = true;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === " " || ch === "\t") continue;
    if (ch === "#" && isBlank(text[i - 1])) return -1;
    if (scalarStart && (ch === "'" || ch === '"')) {
      const end = closingQuote(text, i);
      if (end === -1) return -1;
      i = end;
      scalarStart = false;
      quoted = true;
      continue;
    }
    if (scalarStart && NOT_WRITTEN.has(ch)) return -1;
    const wasQuoted = quoted;
    quoted = false;
    if (ch === "{" || ch === "[") {
      if (!scalarStart) return -1;
      open.push(CLOSER[ch] as string);
    } else if (ch === "}" || ch === "]") {
      if (open.pop() !== ch) return -1;
      if (open.length === 0) return i + 1;
      scalarStart = false;
    } else if (ch === ",") {
      if (open.length === 1) commas.push(i);
      scalarStart = true;
    } else if (ch === ":" && (wasQuoted || i + 1 === text.length || isBlank(text[i + 1]))) {
      scalarStart = true;
    } else if (ch === ":" && "{}[],".includes(text[i + 1] as string)) {
      return -1;
    } else {
      // Skip the rest of a run of characters with no meaning here in one native step (one character class: no
      // backtracking).
      PLAIN_RUN.lastIndex = i + 1;
      if (PLAIN_RUN.test(text)) i = PLAIN_RUN.lastIndex - 1;
      scalarStart = false;
    }
  }
  return -1;
}

/** A run of characters that are not blanks, quotes, comment, flow or mapping indicators. */
const PLAIN_RUN = /[^ \t#'"{}[\],:]+/y;

/** One scalar value as written in a flow mapping (already scanned): unquoted, or a nested collection kept as text. */
function flowScalar(text: string): string | null {
  if (text.startsWith("'") || text.startsWith('"')) {
    return closingQuote(text, 0) === text.length - 1 ? unquoteScalar(text) : null;
  }
  if (text.startsWith("{") || text.startsWith("[")) return text;
  return hasMappingColon(text) ? null : text;
}

/** The parts of a one-line flow mapping (already scanned, `end` past its `}`) as children; null for any part that is not `key: value` or a key given twice. */
function flowMap(text: string, end: number, commas: number[], line: number): Map<string, YamlNode> | null {
  const children = new Map<string, YamlNode>();
  const bounds = [0, ...commas, end - 1];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const part = trimBlanks(text.slice((bounds[k] as number) + 1, bounds[k + 1]));
    if (part === "") {
      if (k + 2 === bounds.length && (k > 0 || commas.length === 0)) continue;
      return null;
    }
    const pair = splitKey(part);
    if (pair === null || !keyAllowed(part, pair.key) || children.has(pair.key)) return null;
    const value = flowScalar(pair.value);
    if (value === null) return null;
    children.set(pair.key, { value, line, children: null });
  }
  return children;
}

/** A block value as written after its key: `closed` when it is a scalar or a flow collection (nothing may nest under it). */
type BlockValue = { value: string; children: Map<string, YamlNode> | null; closed: boolean };

/**
 * A value as written after `key:` on a block line, comment cut off: empty, a quoted scalar, a one-line flow mapping (as
 * children), a one-line flow sequence (as text) or a plain scalar. Null for what pnpm never writes and the reader cannot
 * read: an anchor, alias, tag or block scalar, a quote or a flow collection not closed on the line, text after a closing
 * quote or bracket, a `: ` inside a plain scalar.
 */
function blockValue(text: string, line: number): BlockValue | null {
  if (text === "" || text.startsWith("#")) return { value: "", children: null, closed: false };
  const first = text[0] as string;
  if (NOT_WRITTEN.has(first)) return null;
  if (first === "'" || first === '"') {
    const end = closingQuote(text, 0);
    if (end === -1 || !restIsComment(text, end + 1)) return null;
    return { value: unquoteScalar(text.slice(0, end + 1)), children: null, closed: true };
  }
  if (first === "{" || first === "[") {
    const commas: number[] = [];
    const end = scanFlow(text, commas);
    if (end === -1 || !restIsComment(text, end)) return null;
    if (first === "[") return { value: text.slice(0, end), children: null, closed: true };
    const children = flowMap(text, end, commas, line);
    return children === null ? null : { value: "", children, closed: true };
  }
  const value = trimBlanks(text.slice(0, commentAt(text)));
  return hasMappingColon(value) ? null : { value, children: null, closed: true };
}

/** The headers pnpm gives a text on several lines: literal, or folded by a pnpm before 8, with js-yaml's indicators. */
const BLOCK_HEADER = /^[|>]2?[-+]?$/;
/** The value the tree holds for such a text: never a name, a version or a source. */
const BLOCK_TEXT = "|";

/**
 * The index of the first line after the block scalar whose header is on line `header`, under a key indented by `indent`;
 * -1 when pnpm would not write it so. pnpm indents the text by two more spaces, and names that indentation in the header
 * only when the text starts with a space; YAML ends it at the first line that is not blank and has fewer.
 */
function blockTextEnd(lines: readonly string[], header: number, indent: number, named: boolean): number {
  const text = indent + 2;
  let started = false;
  let n = header + 1;
  for (; n < lines.length; n++) {
    const raw = lines[n] as string;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") continue;
    if (line.includes("\r")) return -1;
    let spaces = 0;
    while (spaces < line.length && line[spaces] === " ") spaces++;
    // Without a named indentation, YAML takes it from the lines up to the first text, blank ones with spaces included.
    if (!started && !named && spaces >= text && (spaces > text || spaces === line.length)) return -1;
    if (spaces === line.length && spaces < text) continue;
    if (spaces < text) break;
    started = true;
  }
  return started ? n : -1;
}

/**
 * One YAML document as a tree of its block mappings, by indentation: the subset pnpm writes in pnpm-lock.yaml (block
 * mappings, one-line flow mappings and sequences, block sequences, plain and quoted scalars, comments, and the
 * `deprecated` message of an entry of `packages` as a block scalar), read the way js-yaml (which pnpm loads the lockfile
 * with) reads it. A block sequence's items are the `items` of its key, a scalar one with no value; a one-line flow mapping
 * becomes children. Null for anything else, so it is never guessed at: an anchor, alias, tag, any other block scalar or
 * merge key, an explicit `?` key that is not a scalar on one line followed by its `:` line
 * (js-yaml writes one for a key over 1024 characters), a line that is no `key: value` (a value continued on the next
 * line), a flow collection across lines, a key given twice in one mapping, a list beside the keys of a mapping, a
 * `__proto__` key, a tab in the indentation or a lone CR, a child under a scalar, a directive, a double-quoted key with an
 * escape YAML does not have, or a document marker after the first line with content. One pass, an explicit stack, linear
 * in the text.
 */
export function parseYamlTree(text: string, lineOffset = 0): YamlNode | null {
  const root: YamlNode = { value: "", line: 0, children: new Map() };
  const stack: Array<{ indent: number; node: YamlNode; closed: boolean; item?: true }> = [
    { indent: -1, node: root, closed: false },
  ];
  /** The open node a line at `indent` goes under, or null when that node is a scalar or a flow collection. */
  const parentAt = (indent: number) => {
    while (stack.length > 1 && (stack[stack.length - 1] as { indent: number }).indent >= indent) stack.pop();
    const top = stack[stack.length - 1] as { node: YamlNode; closed: boolean };
    return top.closed ? null : top.node;
  };
  /** The open node a list item at `indent` belongs to: the one above it, or the key at that very indentation. */
  const listAt = (indent: number) => {
    const top = () => stack[stack.length - 1] as (typeof stack)[number];
    while (top().indent > indent || (top().indent === indent && top().item)) stack.pop();
    return top();
  };
  const lines = text.split("\n");
  let started = false;
  let explicit: { key: string; indent: number; line: number } | null = null;
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n] as string;
    const i = n + lineOffset;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    // js-yaml breaks a line at a lone CR too; pnpm never writes one.
    if (line.includes("\r")) return null;
    let indent = 0;
    while (indent < line.length && line[indent] === " ") indent++;
    const tabbed = line[indent] === "\t";
    const content = trimBlanks(line.slice(indent));
    if (content === "" || (content.startsWith("#") && !tabbed)) continue;
    if (tabbed) return null;
    if (indent === 0 && content === "---" && !started) {
      started = true;
      continue;
    }
    started = true;
    // Block sequence items (`- a`, `- - a`, `- key: value`): each opens an anonymous node the lines under it belong to.
    let at = 0;
    let itemIndent = indent;
    while (content[at] === "-" && (at + 1 === content.length || content[at + 1] === " ")) {
      const { node: list, indent: above, closed } = listAt(itemIndent);
      if (closed || list.children !== null) return null;
      const item: YamlNode = { value: "", line: i + 1, children: null };
      list.items ??= [];
      if (above < itemIndent) list.items.push(item);
      stack.push({ indent: itemIndent, node: item, closed: false, item: true });
      let next = at + 1;
      while (content[next] === " ") next++;
      itemIndent += next - at;
      at = next;
    }
    if (at === content.length) continue;
    let rest = at === 0 ? content : content.slice(at);
    if (rest.startsWith("\t") || rest.startsWith("-\t")) return null;
    if (explicit !== null) {
      // The `:` line of an explicit key, at its indent: the value follows, or a mapping whose first key is on this line.
      if (itemIndent !== explicit.indent || !(rest === ":" || rest.startsWith(": "))) return null;
      const parent = parentAt(itemIndent);
      if (parent === null || parent.items !== undefined) return null;
      if (parent.children === null) parent.children = new Map();
      if (parent.children.has(explicit.key)) return null;
      const node: YamlNode = { value: "", line: explicit.line, children: null };
      parent.children.set(explicit.key, node);
      explicit = null;
      let next = 1;
      while (rest[next] === " ") next++;
      const after = rest.slice(next);
      const inner = after === "" ? null : splitKey(after);
      if (inner === null) {
        const value = blockValue(after, i + 1);
        if (value === null) return null;
        node.value = value.value;
        node.children = value.children;
        stack.push({ indent: itemIndent, node, closed: value.closed });
        continue;
      }
      stack.push({ indent: itemIndent, node, closed: false });
      itemIndent += next;
      rest = after;
    } else if (rest === "?" || rest.startsWith("? ")) {
      // An explicit key (js-yaml writes one for a key over 1024 characters): a scalar, its value on the next line.
      const key = explicitKey(trimBlanks(rest.slice(1)));
      if (key === null) return null;
      explicit = { key, indent: itemIndent, line: i + 1 };
      continue;
    }
    const pair = splitKey(rest);
    if (pair === null) {
      if (at === 0) return null;
      // A scalar item: its shape is checked, and it is closed to anything nested under it.
      if (blockValue(rest, i + 1)?.closed !== true) return null;
      (stack[stack.length - 1] as { closed: boolean }).closed = true;
      continue;
    }
    if (!keyAllowed(rest, pair.key)) return null;
    const parent = parentAt(itemIndent);
    if (parent === null || parent.items !== undefined) return null;
    if (parent.children === null) parent.children = new Map();
    if (parent.children.has(pair.key)) return null;
    const inPackage = stack.length === 3 && stack[1]?.node === root.children?.get("packages");
    if (inPackage && rest.startsWith("deprecated:") && BLOCK_HEADER.test(pair.value)) {
      const end = blockTextEnd(lines, n, itemIndent, pair.value.includes("2"));
      if (end === -1) return null;
      const node: YamlNode = { value: BLOCK_TEXT, line: i + 1, children: null };
      parent.children.set(pair.key, node);
      stack.push({ indent: itemIndent, node, closed: true });
      n = end - 1;
      continue;
    }
    const value = blockValue(pair.value, i + 1);
    if (value === null) return null;
    const node: YamlNode = { value: value.value, line: i + 1, children: value.children };
    parent.children.set(pair.key, node);
    stack.push({ indent: itemIndent, node, closed: value.closed });
  }
  return explicit === null ? root : null;
}

const LINK = "link:";
const FILE = "file:";

/**
 * Whether a node that should hold a mapping holds something else: text (a flow mapping inside another, which the tree
 * keeps as it is) or a list. pnpm never writes either, and takes a list for a mapping whose keys are the positions.
 */
const isUnread = (node: YamlNode | undefined): boolean =>
  node !== undefined && (node.items !== undefined || (node.children === null && node.value !== ""));

/** Whether a node that should hold a string holds a mapping or a list, or a collection the tree keeps as text. */
const isCollection = (node: YamlNode | undefined): boolean =>
  node !== undefined &&
  (node.children !== null || node.items !== undefined || node.value.startsWith("{") || node.value.startsWith("["));

/** A dependency an importer or a package lists: what it resolves to, and what the manifest asks for where that is written. */
interface ListedDependency {
  name: string;
  version: string | null;
  specifier: string | null;
  line: number;
}

/**
 * The dependencies in `sections` of an importer (v6 and later: `name: {specifier, version}`; v5: `name: version`, with the
 * specifiers in `specifiers`) or of a package (`name: version`), each as often as it is listed. Null when a section or a
 * dependency is written so that the tree does not show what it holds: pnpm would still read it.
 */
function listedDependencies(
  node: Map<string, YamlNode> | null,
  sections: readonly string[],
): ListedDependency[] | null {
  const specifiers = node?.get("specifiers");
  if (isUnread(specifiers)) return null;
  const listed: ListedDependency[] = [];
  for (const section of sections) {
    const dependencies = node?.get(section);
    if (isUnread(dependencies)) return null;
    for (const [name, dependency] of dependencies?.children ?? []) {
      const version = dependency.children === null ? dependency : dependency.children.get("version");
      const specifier = dependency.children?.get("specifier") ?? specifiers?.children?.get(name);
      if (isCollection(version) || isCollection(specifier)) return null;
      const { line } = dependency;
      listed.push({ name, version: version?.value ?? null, specifier: specifier?.value ?? null, line });
    }
  }
  return listed;
}

/**
 * A v5 key: a name after an optional registry host, `/`, a version, and peers or a patch hash after `_`. `(?!\d)` keeps
 * the patch number whole: what follows it may hold digits too, and giving them back one by one is quadratic.
 */
const V5_KEY = /^(@?[^@/]+(?:\/@?[^@/]+)*?)\/(\d+\.\d+\.\d+(?!\d)[^@/_]*)(?:_|$)/;

/**
 * The name and version of a pnpm package key: `/name@1.0.0(peer)` (v6), `name@1.0.0` (v9) or `/name/1.0.0_peer@2.0.0`
 * (v5, also `registry.host/name/1.0.0` for a package of another registry, which is named without the host). A key that
 * starts with a scope is of version 9, where a name may look like a version (`@s/1.2.3_x@1.0.0`).
 */
export function pnpmKeyParts(key: string): { name: string | null; version: string | null } {
  let text = key.startsWith("/") ? key.slice(1) : key;
  const paren = text.indexOf("(");
  if (paren !== -1) text = text.slice(0, paren);
  const v5 = key.startsWith("@") ? null : V5_KEY.exec(text);
  if (v5 !== null) {
    const path = (v5[1] as string).split("/");
    const scope = path.at(-2) ?? "";
    const name = path.at(-1) as string;
    return { name: scope.startsWith("@") ? `${scope}/${name}` : name, version: v5[2] as string };
  }
  const at = text.indexOf("@", 1);
  if (at !== -1) return { name: text.slice(0, at), version: text.slice(at + 1) };
  const slash = text.lastIndexOf("/");
  if (slash <= 0) return { name: text === "" ? null : text, version: null };
  const version = text.slice(slash + 1);
  const underscore = version.indexOf("_");
  return { name: text.slice(0, slash), version: underscore === -1 ? version : version.slice(0, underscore) };
}

/**
 * A `snapshots` key without its patch hash and peers, which is the `packages` key of the same package, as pnpm cuts it
 * (`removeSuffix`): the run of balanced parentheses the key ends with.
 */
function packageKeyOf(key: string): string {
  if (!key.endsWith(")")) return key;
  let open = 0;
  for (let i = key.length - 1; i >= 0; i--) {
    if (key[i] === ")") open++;
    else if (key[i] === "(") open--;
    else if (open === 0) return key.slice(0, i + 1);
  }
  return key;
}

/** The `file:` path in a package key (`name@file:path`, `file:path`), its peers and patch hash cut off, or null. */
function filePathOf(key: string): string | null {
  const id = packageKeyOf(key);
  if (id.startsWith(FILE)) return id;
  const at = id.indexOf(`@${FILE}`);
  return at === -1 ? null : id.slice(at + 1);
}

/**
 * Where a package comes from: what its `resolution` says, or else the `file:` path in its key. The path counts before a
 * URL too: pnpm 11 and later take the tarball of such a key from the key, not from the resolution.
 */
function pnpmSource(key: string, resolution: Map<string, YamlNode> | null): LockSource {
  const source = resolutionSource(key, resolution);
  if (source.kind === "git" || source.kind === "file") return source;
  const path = filePathOf(key);
  if (path === null) return source;
  return { kind: "file", text: source.kind === "url" ? `${path} ${source.text}` : path };
}

/**
 * What a package's integrity is the hash of, whatever peers its key names and whichever lockfile version wrote the key:
 * the package and version for one from a public registry, else where it comes from: the archive, or the package and version
 * on the registry a URL names (`hasArchive` false: a `registry`, or one built into pnpm, shared by many packages). Nothing
 * for a tool, whose archives have hashes of their own, and for a version 5 key that names a registry host
 * (`host/name/1.0.0`).
 */
function fileOf(
  key: string,
  { name, version }: { name: string | null; version: string | null },
  source: LockSource,
  hasArchive: boolean,
): Pick<LockEntry, "hashed" | "hashOptional"> {
  if (isToolKey(key)) return { hashOptional: true };
  if (source.kind === "url" && !source.allowed) {
    return { hashed: hasArchive ? source.text : `${source.text} ${name}@${version}` };
  }
  if (source.kind !== "registry" && source.kind !== "url") return {};
  return /^[^/@]+\//.test(key) ? {} : { hashed: `${name}@${version}` };
}

/** The registries pnpm asks for a package by the name before its version (`x@gh:1.0.0`) without a setting that names them. */
const NAMED_REGISTRIES: Readonly<Record<string, string>> = {
  gh: GITHUB_REGISTRY_URL,
  npmjs: "https://registry.npmjs.org/",
};

/**
 * The registry pnpm asks for a package when nothing in its `resolution` names a place, where it is built into pnpm: JSR
 * for the scope `@jsr` (pnpm 10 and later), and those of `NAMED_REGISTRIES` (pnpm 11 and later). Null for the registry the
 * settings name. The name ends at the first `@` after its first character, as pnpm cuts it, whatever it looks like.
 */
function builtInRegistry(key: string): string | null {
  const id = key.startsWith("/") ? key.slice(1) : key;
  const named = /^.[^@]*@(gh|npmjs):/s.exec(id)?.[1];
  if (named !== undefined) return NAMED_REGISTRIES[named] ?? null;
  return id.startsWith("@jsr/") ? JSR_REGISTRY_URL : null;
}

/** Whether a key names two registries: pnpm asks JSR for the scope `@jsr`, whatever prefix stands before the version. */
const namesTwoRegistries = (key: string): boolean => /^\/?@jsr\/[^@]*@(?:gh|npmjs):/.test(key);

/**
 * The source a `resolution` names. pnpm goes by the `type` when there is one and ignores the other fields, so a git
 * repository or a directory is the source whatever `tarball` stands beside it, and a `binary` comes from its `url` (for a
 * tool pnpm downloads itself, `toolArchives` judges it). Else the source is the `tarball`, or the `registry` pnpm 7 and
 * older ask instead of the configured one, or the one pnpm knows for the key (`builtInRegistry`).
 */
function resolutionSource(key: string, resolution: Map<string, YamlNode> | null): LockSource {
  const field = (name: string) => resolution?.get(name)?.value;
  const type = field("type");
  const repo = field("repo");
  // The commit and the directory in it decide what is installed, also where the key names another commit.
  const path = field("path");
  if (type === "git" || repo !== undefined) {
    return { kind: "git", text: [repo ?? "", field("commit") ?? "", path ?? ""].join("\n") };
  }
  const directory = field("directory");
  if (type === "directory" || directory !== undefined) return { kind: "file", text: directory ?? "" };
  if (type === "binary" && !isToolKey(key)) return sourceOfResolved(field("url") ?? "");
  if (type === "binary" || type === "variations") return { kind: "registry" };
  if (type === "crate") return sourceOfResolved(CRATES_URL);
  const archive = field("tarball") ?? field("registry") ?? (type === undefined ? builtInRegistry(key) : null);
  if (archive === null) return { kind: "registry" };
  return sourceOfResolved(path === undefined ? archive : `${archive}#path=${path}`);
}

/**
 * Whether the reader can judge a resolution of this `type`: git, a directory or one archive; a custom one
 * (`custom:name`), which only a fetcher in the repository's own pnpmfile installs; and, on a tool's key, a list of
 * archives or a crate. For another package pnpm writes no other type, and installs from what it names (`variations` from
 * the archives, the names of pnpm 10's own fetchers from a `tarball` that says something else than it seems to).
 */
function typeReadable(key: string, type: string): boolean {
  if (["git", "directory", "binary"].includes(type) || type.startsWith("custom:")) return true;
  return (type === "variations" || type === "crate") && isToolKey(key);
}

/**
 * The archives a tool's resolution lists: the `url` of a `binary`, or of each of its `variants`, one per platform. None
 * for any other package, and null when one of them is not a `binary` with a plain `url`, or the list is empty.
 */
function toolArchives(key: string, resolution: Map<string, YamlNode> | null): LockArtifact[] | null {
  const type = resolution?.get("type")?.value;
  if (resolution === null || !isToolKey(key) || (type !== "binary" && type !== "variations")) return [];
  const listed =
    type === "binary"
      ? [resolution]
      : resolution.get("variants")?.items?.map((item) => item.children?.get("resolution"));
  if (listed === undefined || listed.length === 0) return null;
  const tool = packageKeyOf(key);
  const archives: LockArtifact[] = [];
  for (const one of listed) {
    const fields = one instanceof Map ? one : one?.children;
    const url = fields?.get("url");
    const integrity = fields?.get("integrity");
    if (fields?.get("type")?.value !== "binary" || url === undefined || isCollection(url) || url.value === "") {
      return null;
    }
    if (isCollection(integrity)) return null;
    const archive = toolArchive(tool, url.value, url.line);
    archives.push(integrity === undefined ? archive : { ...archive, integrity: integrity.value });
  }
  return archives;
}

/** A dependency a lockfile links to a directory, for `strayLinks`. */
interface DependencyLink {
  /** The directory the link starts from, as the lockfile names it, and the link's path. */
  from: string;
  path: string;
  name: string;
  /** What the manifest, or the overrides the lockfile records, ask for under this name. */
  asked: Asked;
  line: number;
}

/** The directories specifiers ask for themselves (`directoryAt`), and whether one asks for a project of the workspace. */
interface Asked {
  directories: ReadonlySet<string>;
  workspace: boolean;
}

/**
 * The other package an importer lists for a dependency it asks for by a range or tag of its own name (`evil@1.0.0` under
 * `^1.0.0`), or of the package an `npm:` alias names. pnpm installs it, also with a frozen lockfile, and never writes it: an alias has a specifier of its own.
 * Null when the version names the dependency, or a place (`link:`, `file:`, a URL), which is judged as a source.
 */
function swappedPackage(name: string, specifier: string, version: string): string | null {
  const asked = /^npm:/i.test(specifier.trim()) ? npmAliasTarget(specifier) : /[:/]/.test(specifier) ? null : name;
  if (asked === null || /^[a-z][a-z\d+.-]*:/i.test(version)) return null;
  const paren = version.indexOf("(");
  const id = paren === -1 ? version : version.slice(0, paren);
  if (/^\d/.test(id)) return null;
  const installed = pnpmKeyParts(id).name;
  return installed === null || installed === asked ? null : installed;
}

/** The longest directory a link is resolved from, in characters: no real path is longer, and each link costs its length. */
const MAX_DIRECTORY = 4096;

/** A path from the lockfile's directory with `.` and `..` resolved; leading `..` stay (`""` is the directory itself). */
function plainDirectory(from: string, path: string): string {
  const parts: string[] = [];
  for (const part of `${from}/${path}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length > 0 && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

/** The directory a `link:` path names, as `plainDirectory` writes it; an absolute one keeps its first `/`. */
const directoryAt = (from: string, path: string): string =>
  path.startsWith("/") ? `/${plainDirectory("", path)}` : plainDirectory(from, path);

/**
 * A specifier that names a directory, which D05 judges where it is declared: `link:` or `file:` and a path, or a path that
 * starts with a dot.
 */
const DIRECTORY_SPEC = /^(?:(?:link|file):|(?=\.))(.*)$/s;

/**
 * What `specs` ask for, read from the directory `from` (no directory when that is over `MAX_DIRECTORY`). A `workspace:`
 * path asks for neither: pnpm links it whether or not it is a project, and only the lockfile says if it is one.
 */
function askedBy(from: string, specs: Iterable<string>): Asked {
  const directories = new Set<string>();
  let workspace = false;
  for (const written of specs) {
    const spec = written.replaceAll("\\", "/");
    const path = DIRECTORY_SPEC.exec(spec)?.[1];
    if (path === undefined) workspace ||= spec.startsWith("workspace:") && !isWorkspacePath(spec);
    else if (from.length <= MAX_DIRECTORY) directories.add(directoryAt(from, path));
  }
  return { directories, workspace };
}

const ASKED_NOTHING: Asked = askedBy("", []);

/** What the `overrides` a lockfile records ask for, by the name of the package each replaces. */
function askedByOverrides(overrides: Map<string, YamlNode>): Map<string, Asked> {
  const specs = new Map<string, string[]>();
  for (const [selector, { value }] of overrides) {
    const name = pnpmTarget(selector);
    const known = specs.get(name);
    if (known === undefined) specs.set(name, [value]);
    else known.push(value);
  }
  return new Map([...specs].map(([name, values]) => [name, askedBy("", values)]));
}

/**
 * The links that lead neither to a project of the lockfile nor to the very directory the manifest asks for, each once, as
 * an entry from a local directory. pnpm links a dependency with a version range or `workspace:*` only to a project of its
 * workspace, which the lockfile lists as an importer (or to the directory that project publishes). A workspace whose
 * projects have a lockfile each lists only one of them, so there a `workspace:` link may lead anywhere (`alone`). A
 * package may link what a project links itself, under the same name: pnpm gives a peer the copy beside the package.
 */
function strayLinks(
  links: { projects: readonly DependencyLink[]; packages: readonly DependencyLink[] },
  projects: ReadonlySet<string>,
  alone: boolean,
): LockEntry[] {
  const stray = new Map<string, LockEntry>();
  const beside = new Map<string, Set<string>>();
  const normal = ({ from, path, name, asked }: DependencyLink, ofPackage: boolean): boolean => {
    if (from.length > MAX_DIRECTORY) return false;
    const directory = directoryAt(from, path);
    if (projects.has(directory)) return true;
    if (ofPackage && beside.get(name)?.has(directory)) return true;
    if (!asked.directories.has(directory) && !(alone && asked.workspace)) return false;
    if (!ofPackage) beside.set(name, (beside.get(name) ?? new Set()).add(directory));
    return true;
  };
  const judge = (link: DependencyLink, ofPackage: boolean): void => {
    if (normal(link, ofPackage)) return;
    const { from, path, name, line } = link;
    const text = `${LINK}${path}`;
    // Cut, so that many links from one very long directory cost no more than its first characters each.
    const key = `${from.slice(0, MAX_DIRECTORY)}>${name}@${text}`;
    if (stray.has(key)) return;
    stray.set(key, { key, name, version: null, integrity: null, source: { kind: "file", text }, line });
  };
  for (const link of links.projects) judge(link, false);
  for (const link of links.packages) judge(link, true);
  return [...stray.values()];
}

/** The resolution keys that decide what is installed: `resolutionSource` and D04's hash comparison read them. */
const RESOLUTION_KEYS = ["tarball", "type", "repo", "directory", "url", "registry", "integrity"] as const;

/**
 * A package's `resolution` as the reader can judge it: its fields (null when there is none), or undefined when it is
 * something the reader cannot read: a scalar or nothing in place of a mapping, a `type` it does not know
 * (`typeReadable`), or a key of `RESOLUTION_KEYS` whose value is not a plain string (empty, a nested collection, or a
 * mapping under it), or a `registry` where pnpm asks one it knows itself (pnpm writes the field for neither).
 */
function readableResolution(key: string, node: YamlNode | undefined): Map<string, YamlNode> | null | undefined {
  if (node === undefined) return null;
  if (node.children === null) return undefined;
  for (const name of RESOLUTION_KEYS) {
    const field = node.children.get(name);
    if (field === undefined) continue;
    if (field.children !== null || field.value === "" || field.value.startsWith("{") || field.value.startsWith("["))
      return undefined;
  }
  if (node.children.has("registry") && builtInRegistry(key) !== null) return undefined;
  const type = node.children.get("type")?.value;
  return type === undefined || typeReadable(key, type) ? node.children : undefined;
}

/**
 * Whether a package's `version` field contradicts a registry key of lockfile version 9 (`name@1.0.0`, `@s/name@1.0.0`,
 * `name@gh:1.0.0`). pnpm writes the field only for a key with no registry version in it (`file:`, a URL, a commit), and
 * downloads the field's version, not the key's.
 */
function contradictsKey(key: string, version: string | undefined): boolean {
  const own = /^(?:@[^/@]+\/)?[^/@]+@(?:(?:gh|npmjs):)?(\d+\.\d+\.\d+(?:[-+][^(]*)?)(?:\(|$)/.exec(key)?.[1];
  return own !== undefined && version !== undefined && version !== own;
}

/**
 * The YAML documents pnpm reads from the text: pnpm (10 and later) strips a first `---\n…\n---\n` document (the env
 * lockfile of config dependencies) and loads the rest as the lockfile. Both are read here, so neither can hide an entry.
 */
function pnpmDocuments(text: string): Array<{ text: string; lineOffset: number }> {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.startsWith("---\n")) {
    const separator = body.indexOf("\n---\n", 4);
    if (separator !== -1) {
      const env = body.slice(4, separator + 1);
      let lines = 0;
      for (let i = 0; i < env.length; i++) if (env[i] === "\n") lines++;
      return [
        { text: env, lineOffset: 1 },
        { text: body.slice(separator + 5), lineOffset: lines + 2 },
      ];
    }
  }
  return [{ text: body, lineOffset: 0 }];
}

/** The entries of a top-level section, none when it is absent; null when it or one of its entries is no mapping. */
function sectionOf(root: Map<string, YamlNode>, name: string): Map<string, YamlNode> | null {
  const node = root.get(name);
  if (node === undefined) return new Map();
  const entries = node.children;
  // A list, or an entry that is one, has no children either.
  return entries === null || [...entries.values()].some((entry) => entry.children === null) ? null : entries;
}

/** The lockfile versions the reader knows, 5 to 9, as pnpm writes them (`5.4`, `'9.0'`, `5.4-inlineSpecifiers`). */
const KNOWN_VERSION = /^[5-9](?!\d)/;

/** The sections of a package in which pnpm records what its dependencies resolve to. */
const PACKAGE_SECTIONS = ["dependencies", "optionalDependencies"] as const;

/**
 * A pnpm-lock.yaml (lockfile versions 5 to 9). Importers come from `importers` (or, for a single project, the
 * top-level sections); entries from `packages`, keyed by their package key, with the integrity and the source of their
 * `resolution`, and from each link that leads to a directory nothing asks for (`strayLinks`). pnpm installs what
 * `snapshots` lists (lockfile version 9), each with the fields of its `packages` entry laid over its own, so a snapshot
 * with no such entry is an entry too. With an env document first (pnpm 10 and later), both documents' importers and
 * entries are read. Null when the lockfile document has no `lockfileVersion` or a document has one the reader does not
 * know (`KNOWN_VERSION`; version 13.0, which pnpm 12 writes as JSON on request, is one), when a document is not in the
 * YAML subset pnpm writes (`parseYamlTree`), when a package's resolution cannot be read (`readableResolution`,
 * `toolArchives`), when a snapshot has a `resolution` or a `version` (pnpm writes them in `packages` only, and would use
 * these), when a package's `version` is not its key's (`contradictsKey`), when what an importer or a package depends on
 * cannot be read (`listedDependencies`), or when a section or an entry is no mapping the reader sees: an unparsable
 * lockfile is reported unread, never judged on a guess.
 */
export function parsePnpmLock(text: string): ParsedLockfile | null {
  const documents: Array<Map<string, YamlNode>> = [];
  for (const document of pnpmDocuments(text)) {
    const tree = parseYamlTree(document.text, document.lineOffset);
    if (tree === null) return null;
    documents.push(tree.children as Map<string, YamlNode>);
  }
  if (!(documents[documents.length - 1] as Map<string, YamlNode>).has("lockfileVersion")) return null;
  const importers = new Map<string, Map<string, string>>();
  const links = new Map<string, Map<string, string>>();
  const unlinked = new Set<string>();
  const catalogued = new Map<string, Map<string, ManifestDependency[]>>();
  const overridden = new Map<string, ManifestDependency>();
  const overrideSpecs = new Map<string, Set<string>>();
  const parentOverrideSpecs = new Map<string, ParentOverride[]>();
  const swapped: SwappedDependency[] = [];
  const projects = new Set<string>();
  const linked: { projects: DependencyLink[]; packages: DependencyLink[] } = { projects: [], packages: [] };
  /** Reads an importer; false when it cannot be read. */
  const addImporter = (dir: string, node: Map<string, YamlNode>): boolean => {
    const listed = listedDependencies(node, INSTALLED_SECTIONS);
    if (listed === null) return false;
    const specs = new Map<string, string>();
    const found = new Map<string, string>();
    const targets = catalogued.get(dir) ?? new Map<string, ManifestDependency[]>();
    for (const { name, version, specifier, line } of listed) {
      if (specifier !== null) specs.set(name, specifier);
      if (specifier !== null && isCatalogSpec(specifier)) {
        const target = catalogTarget(name, version, line);
        if (target === "unread") return false;
        // From every place that lists it, in each section and document: none of them hides another.
        if (target !== null) targets.set(name, [...(targets.get(name) ?? []), target]);
      }
      const other = version === null || specifier === null ? null : swappedPackage(name, specifier, version);
      if (other !== null) swapped.push({ dir, name, installed: other, line });
      if (version === null || !version.startsWith(LINK)) {
        unlinked.add(name);
        continue;
      }
      const path = version.slice(LINK.length);
      // Linked to two directories under two sections: the links do not show which one pnpm uses.
      if ((found.get(name) ?? path) !== path) unlinked.add(name);
      found.set(name, path);
      const asked = askedBy(dir, specifier === null ? [] : [specifier]);
      linked.projects.push({ from: dir, path, name, asked, line });
    }
    if (targets.size > 0) catalogued.set(dir, targets);
    if (found.size > 0) links.set(dir, new Map([...found, ...(links.get(dir) ?? [])]));
    const known = importers.get(dir);
    if (known === undefined) importers.set(dir, specs);
    else for (const [name, spec] of specs) if (!known.has(name)) known.set(name, spec);
    const own = plainDirectory(dir, "");
    projects.add(own);
    const published = node.get("publishDirectory")?.value;
    if (published) {
      const directory = plainDirectory(dir, published);
      if (own === "" ? !directory.startsWith("..") : directory.startsWith(`${own}/`)) projects.add(directory);
    }
    return true;
  };
  const entries: LockEntry[] = [];
  for (const root of documents) {
    const version = root.get("lockfileVersion");
    if (version !== undefined && !KNOWN_VERSION.test(version.value)) return null;
    const listed = root.get("importers");
    if (isUnread(listed)) return null;
    if (listed !== undefined && listed.children !== null) {
      for (const [dir, node] of listed.children) {
        // pnpm calls the lockfile's own directory `.` and reads nothing under an empty name.
        if (dir === "" || isUnread(node)) return null;
        if (!addImporter(dir === "." ? "" : dir, node.children ?? new Map())) return null;
      }
    } else if (!addImporter("", root)) return null;
    const packages = sectionOf(root, "packages");
    const snapshots = sectionOf(root, "snapshots");
    if (packages === null || snapshots === null) return null;
    const applied = root.get("overrides");
    if (isUnread(applied)) return null;
    const overrides = askedByOverrides(applied?.children ?? new Map());
    for (const [selector, { value, line }] of applied?.children ?? []) {
      const name = pnpmTarget(selector);
      overridden.set(selector, appliedOverride(name, value, line, selector));
      // `parent>name` replaces it for the project named `parent` only, or for a package of that name, also where the
      // parent has the same name as the package it replaces (`ms@^2>ms`).
      const parent = pnpmOverrideParent(selector);
      if (parent === null) {
        if (selector === name || selector.startsWith(`${name}@`)) {
          overrideSpecs.set(name, (overrideSpecs.get(name) ?? new Set()).add(value.trim()));
        }
        continue;
      }
      const known = parentOverrideSpecs.get(name);
      const each: ParentOverride = { parent: parent.name, range: parent.range, spec: value.trim() };
      if (known === undefined) parentOverrideSpecs.set(name, [each]);
      else known.push(each);
    }
    /** Reads what a package links; false when it cannot be read. */
    const addLinks = (node: YamlNode): boolean => {
      const dependencies = listedDependencies(node.children, PACKAGE_SECTIONS);
      for (const { name, version, line } of dependencies ?? []) {
        if (!version?.startsWith(LINK)) continue;
        linked.packages.push({
          from: "",
          path: version.slice(LINK.length),
          name,
          asked: overrides.get(name) ?? ASKED_NOTHING,
          line,
        });
      }
      return dependencies !== null;
    };
    for (const [key, node] of packages) {
      const fields = node.children;
      const parts = pnpmKeyParts(key);
      const resolution = readableResolution(key, fields?.get("resolution"));
      const version = fields?.get("version")?.value;
      if (resolution === undefined || contradictsKey(key, version) || !addLinks(node)) return null;
      if (namesTwoRegistries(key)) return null;
      if (isCollection(fields?.get("name")) || isCollection(fields?.get("version"))) return null;
      const artifacts = toolArchives(key, resolution);
      if (artifacts === null) return null;
      const source = pnpmSource(key, resolution);
      const named = { name: fields?.get("name")?.value ?? parts.name, version: version ?? parts.version };
      entries.push({
        key,
        ...named,
        integrity: resolution?.get("integrity")?.value ?? null,
        source,
        ...fileOf(key, named, source, resolution?.has("tarball") === true),
        ...(artifacts.length === 0 ? {} : { artifacts }),
        line: node.line,
      });
    }
    for (const [key, node] of snapshots) {
      if (node.children?.has("resolution") || node.children?.has("version") || !addLinks(node)) return null;
      const packageKey = packageKeyOf(key);
      if (namesTwoRegistries(packageKey)) return null;
      if (packages.has(packageKey)) continue;
      const source = pnpmSource(packageKey, null);
      const named = pnpmKeyParts(packageKey);
      const file = fileOf(packageKey, named, source, false);
      entries.push({ key, ...named, integrity: null, source, ...file, line: node.line });
    }
  }
  entries.push(...strayLinks(linked, projects, importers.size === 1));
  return {
    ecosystem: "npm",
    format: "pnpm",
    entries,
    importers,
    specs: null,
    names: null,
    links,
    unlinked,
    catalogued,
    overrides: overridden,
    overrideSpecs,
    parentOverrideSpecs,
    swapped,
  };
}
