import { INSTALLED_SECTIONS } from "./npmLock.js";
import { sourceOfResolved } from "./specs.js";
import type { LockEntry, LockSource, ParsedLockfile } from "./types.js";

/** One key of the block-YAML tree: its scalar value as written (unquoted), its line, and its children. */
export interface YamlNode {
  value: string;
  line: number;
  children: Map<string, YamlNode> | null;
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

/**
 * A scalar without one pair of surrounding quotes: `''` in a single-quoted one is `'`; a double-quoted one has its YAML
 * escapes decoded, or is kept as written when it holds one YAML does not have.
 */
export function unquoteScalar(text: string): string {
  const value = text.trim();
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

const isBlank = (ch: string | undefined): boolean => ch === " " || ch === "\t";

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
    return { key: unquoteScalar(content.slice(0, end + 1)), value: content.slice(colon + 1).trim() };
  }
  const comment = commentAt(content);
  for (let i = content.indexOf(":"); i !== -1 && i < comment; i = content.indexOf(":", i + 1)) {
    if (i + 1 === content.length || isBlank(content[i + 1])) {
      const key = content.slice(0, i).trim();
      return key === "" ? null : { key, value: content.slice(i + 1).trim() };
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
    const part = text.slice((bounds[k] as number) + 1, bounds[k + 1]).trim();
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
  const value = text.slice(0, commentAt(text)).trimEnd();
  return hasMappingColon(value) ? null : { value, children: null, closed: true };
}

/**
 * One YAML document as a tree of its block mappings, by indentation: the subset pnpm writes in pnpm-lock.yaml (block
 * mappings, one-line flow mappings and sequences, block sequences, plain and quoted scalars, comments), read the way
 * js-yaml (which pnpm loads the lockfile with) reads it. A block sequence's items are read for their shape and kept out
 * of the tree; a one-line flow mapping becomes children. Null for anything else, so it is never guessed at: an anchor,
 * alias, tag, block scalar or merge key, an explicit `?` key that is not a scalar on one line followed by its `:` line
 * (js-yaml writes one for a key over 1024 characters), a line that is no `key: value` (a value continued on the next
 * line), a flow collection across lines, a key given twice in one mapping, a `__proto__` key, a tab in the indentation or
 * a lone CR, a child under a scalar, a directive, a double-quoted key with an escape YAML does not have, or a document
 * marker after the first line with content. One pass, an explicit stack, linear in the text.
 */
export function parseYamlTree(text: string, lineOffset = 0): YamlNode | null {
  const root: YamlNode = { value: "", line: 0, children: new Map() };
  const stack: Array<{ indent: number; node: YamlNode; closed: boolean }> = [{ indent: -1, node: root, closed: false }];
  /** The open node a line at `indent` goes under, or null when that node is a scalar or a flow collection. */
  const parentAt = (indent: number) => {
    while (stack.length > 1 && (stack[stack.length - 1] as { indent: number }).indent >= indent) stack.pop();
    const top = stack[stack.length - 1] as { node: YamlNode; closed: boolean };
    return top.closed ? null : top.node;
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
    const content = line.slice(indent).trimEnd();
    if (content === "" || content.startsWith("#")) continue;
    if (content.startsWith("\t")) return null;
    if (indent === 0 && content === "---" && !started) {
      started = true;
      continue;
    }
    started = true;
    // Block sequence items (`- a`, `- - a`, `- key: value`): each opens an anonymous node the lines under it belong to.
    let at = 0;
    let itemIndent = indent;
    while (content[at] === "-" && (at + 1 === content.length || content[at + 1] === " ")) {
      if (parentAt(itemIndent) === null) return null;
      stack.push({ indent: itemIndent, node: { value: "", line: i + 1, children: null }, closed: false });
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
      if (parent === null) return null;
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
      const key = explicitKey(rest.slice(1).trim());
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
    if (parent === null) return null;
    if (parent.children === null) parent.children = new Map();
    if (parent.children.has(pair.key)) return null;
    const value = blockValue(pair.value, i + 1);
    if (value === null) return null;
    const node: YamlNode = { value: value.value, line: i + 1, children: value.children };
    parent.children.set(pair.key, node);
    stack.push({ indent: itemIndent, node, closed: value.closed });
  }
  return explicit === null ? root : null;
}

/** name → specifier of an importer's installed sections (v6 and later: `name: {specifier, version}`; v5: `specifiers`). */
function importerSpecs(node: Map<string, YamlNode>): Map<string, string> {
  const specs = new Map<string, string>();
  const legacy = node.get("specifiers")?.children ?? null;
  for (const section of INSTALLED_SECTIONS) {
    const deps = node.get(section)?.children;
    if (deps === undefined || deps === null) continue;
    for (const [name, dep] of deps) {
      const spec = dep.children?.get("specifier")?.value ?? legacy?.get(name)?.value;
      if (spec !== undefined) specs.set(name, spec);
    }
  }
  return specs;
}

const LINK = "link:";
const FILE = "file:";

/** Whether a node that should hold a mapping holds text instead: a flow mapping inside another, which pnpm never writes. */
const isUnread = (node: YamlNode | undefined): boolean =>
  node !== undefined && node.children === null && node.value !== "";

/**
 * name → `link:` path of the packages an importer links (v6 and later: `name: {version: link:…}`; v5: `name: link:…`).
 * The name of every other package it installs goes into `unlinked`. Null when a section cannot be read.
 */
function importerLinks(node: Map<string, YamlNode>, unlinked: Set<string>): Map<string, string> | null {
  const links = new Map<string, string>();
  for (const section of INSTALLED_SECTIONS) {
    if (isUnread(node.get(section))) return null;
    for (const [name, dep] of node.get(section)?.children ?? []) {
      const version = dep.children === null ? dep.value : dep.children.get("version")?.value;
      if (version?.startsWith(LINK)) links.set(name, version.slice(LINK.length));
      else unlinked.add(name);
    }
  }
  return links;
}

/** The name and version of a pnpm package key: `/name@1.0.0(peer)` (v6), `name@1.0.0` (v9) or `/name/1.0.0_peer` (v5). */
export function pnpmKeyParts(key: string): { name: string | null; version: string | null } {
  let text = key.startsWith("/") ? key.slice(1) : key;
  const paren = text.indexOf("(");
  if (paren !== -1) text = text.slice(0, paren);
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
 * The source a `resolution` names. pnpm goes by the `type` when there is one and ignores the other fields, so a git
 * repository or a directory is the source whatever `tarball` stands beside it, and a `binary` comes from its `url` (not
 * judged for a tool pnpm downloads itself, `isToolKey`). Else the source is the `tarball`, or the `registry` pnpm 7 and
 * older ask instead of the configured one.
 */
function resolutionSource(key: string, resolution: Map<string, YamlNode> | null): LockSource {
  const field = (name: string) => resolution?.get(name)?.value;
  const type = field("type");
  const repo = field("repo");
  if (type === "git" || repo !== undefined) return { kind: "git", text: repo ?? "" };
  const directory = field("directory");
  if (type === "directory" || directory !== undefined) return { kind: "file", text: directory ?? "" };
  if (type === "binary" && !isToolKey(key)) return sourceOfResolved(field("url") ?? "");
  const archive = field("tarball") ?? field("registry");
  return archive === undefined ? { kind: "registry" } : sourceOfResolved(archive);
}

/** Whether a key is of a tool pnpm downloads itself, such as Node.js (`node@runtime:24.0.0`), by the scheme of its version. */
function isToolKey(key: string): boolean {
  return /^(?:runtime|tool|aqua|gh-release|crate):/.test(pnpmKeyParts(key).version ?? "");
}

/**
 * Whether the reader can judge a resolution of this `type`: git, a directory or one archive; a custom one
 * (`custom:name`), which only a fetcher in the repository's own pnpmfile installs; and any type on a tool's key. For
 * another package pnpm writes no other type, and installs from what it names (`variations` from a list of archives, the
 * names of pnpm 10's own fetchers from a `tarball` that says something else than it seems to).
 */
function typeReadable(key: string, type: string): boolean {
  return ["git", "directory", "binary"].includes(type) || type.startsWith("custom:") || isToolKey(key);
}

/** The resolution keys that decide what is installed: `resolutionSource` and D04's hash comparison read them. */
const RESOLUTION_KEYS = ["tarball", "type", "repo", "directory", "url", "registry", "integrity"] as const;

/**
 * A package's `resolution` as the reader can judge it: its fields (null when there is none), or undefined when it is
 * something the reader cannot read: a scalar or nothing in place of a mapping, a `type` it does not know
 * (`typeReadable`), or a key of `RESOLUTION_KEYS` whose value is not a plain string (empty, a nested collection, or a
 * mapping under it).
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
  const type = node.children.get("type")?.value;
  return type === undefined || typeReadable(key, type) ? node.children : undefined;
}

/**
 * Whether a package's `version` field contradicts a registry key of lockfile version 9 (`name@1.0.0`, `@s/name@1.0.0`).
 * pnpm writes the field only for a key with no registry version in it (`file:`, a URL, a commit), and downloads the
 * field's version, not the key's.
 */
function contradictsKey(key: string, version: string | undefined): boolean {
  const own = /^(?:@[^/@]+\/)?[^/@]+@(\d+\.\d+\.\d+(?:[-+][^(]*)?)(?:\(|$)/.exec(key)?.[1];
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
  return entries === null || [...entries.values()].some((entry) => entry.children === null) ? null : entries;
}

/** The lockfile versions the reader knows, 5 to 9, as pnpm writes them (`5.4`, `'9.0'`, `5.4-inlineSpecifiers`). */
const KNOWN_VERSION = /^[5-9](?!\d)/;

/**
 * A pnpm-lock.yaml (lockfile versions 5 to 9). Importers come from `importers` (or, for a single project, the
 * top-level sections); entries from `packages`, keyed by their package key, with the integrity and the source of their
 * `resolution`. pnpm installs what `snapshots` lists (lockfile version 9), each with the fields of its `packages` entry
 * laid over its own, so a snapshot with no such entry is an entry too. With an env document first (pnpm 10 and later),
 * both documents' importers and entries are read. Null when the lockfile document has no `lockfileVersion` or a document
 * has one the reader does not know (`KNOWN_VERSION`), when a document is not in the YAML subset pnpm writes
 * (`parseYamlTree`), when a package's resolution cannot be read (`readableResolution`), when a snapshot has a `resolution`
 * or a `version` (pnpm writes them in `packages` only, and would use these), when a package's `version` is not its key's
 * (`contradictsKey`), or when a section or an entry is no mapping the reader sees: an unparsable lockfile is reported
 * unread, never judged on a guess.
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
  let followed = true;
  const addImporter = (dir: string, node: Map<string, YamlNode>) => {
    const linked = importerLinks(node, unlinked);
    if (linked === null) followed = false;
    else if (linked.size > 0) links.set(dir, new Map([...linked, ...(links.get(dir) ?? [])]));
    const specs = importerSpecs(node);
    const known = importers.get(dir);
    if (known === undefined) importers.set(dir, specs);
    else for (const [name, spec] of specs) if (!known.has(name)) known.set(name, spec);
  };
  const entries: LockEntry[] = [];
  for (const root of documents) {
    const version = root.get("lockfileVersion");
    if (version !== undefined && !KNOWN_VERSION.test(version.value)) return null;
    const listed = root.get("importers")?.children;
    if (listed !== undefined && listed !== null) {
      for (const [dir, node] of listed) {
        if (isUnread(node)) followed = false;
        addImporter(dir === "." ? "" : dir, node.children ?? new Map());
      }
    } else {
      addImporter("", root);
    }
    const packages = sectionOf(root, "packages");
    const snapshots = sectionOf(root, "snapshots");
    if (packages === null || snapshots === null) return null;
    for (const [key, node] of packages) {
      const fields = node.children;
      const parts = pnpmKeyParts(key);
      const resolution = readableResolution(key, fields?.get("resolution"));
      const version = fields?.get("version")?.value;
      if (resolution === undefined || contradictsKey(key, version)) return null;
      entries.push({
        key,
        name: fields?.get("name")?.value ?? parts.name,
        version: version ?? parts.version,
        integrity: resolution?.get("integrity")?.value ?? null,
        source: pnpmSource(key, resolution),
        line: node.line,
      });
    }
    for (const [key, node] of snapshots) {
      if (node.children?.has("resolution") || node.children?.has("version")) return null;
      const packageKey = packageKeyOf(key);
      if (packages.has(packageKey)) continue;
      const source = pnpmSource(packageKey, null);
      entries.push({ key, ...pnpmKeyParts(packageKey), integrity: null, source, line: node.line });
    }
  }
  return {
    ecosystem: "npm",
    format: "pnpm",
    entries,
    importers,
    specs: null,
    names: null,
    links,
    unlinked,
    ...(followed ? {} : { unfollowed: true as const }),
  };
}
