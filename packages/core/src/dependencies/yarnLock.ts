import { parseYamlTree, type YamlNode } from "./pnpmLock.js";
import { npmAliasTarget, sourceOfResolved, splitSpec } from "./specs.js";
import type { LockEntry, LockSource, ParsedLockfile } from "./types.js";
import { isAllowedRegistryUrl } from "./urls.js";

/** The package name of a `name@range` spec, as yarn splits it (`splitSpec`). */
export function nameOfSpec(spec: string): string | null {
  return splitSpec(spec)?.name ?? null;
}

/** One part of a locator's `::` bindings, decoded as a query string; null when it cannot be. */
function decodeBinding(text: string): string | null {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return null;
  }
}

/**
 * The source of a berry `npm:` reference: the registry, unless its bindings (`npm:1.0.0::__archiveUrl=https%3A…`) hold an
 * `__archiveUrl`, which yarn downloads instead of asking the registry. It writes one for a registry whose tarball paths
 * are not `/<name>/-/<name>-<version>.tgz` (GitHub Packages). The URL is judged like any resolved URL; one that cannot
 * be decoded, is given twice or is no URL (a path, which yarn never writes) is on no allowed registry.
 */
function npmSource(reference: string): LockSource {
  const at = reference.indexOf("::");
  if (at === -1) return { kind: "registry" };
  const urls: Array<string | null> = [];
  for (const binding of reference.slice(at + 2).split("&")) {
    const equals = binding.indexOf("=");
    const key = equals === -1 ? binding : binding.slice(0, equals);
    if (decodeBinding(key) === "__archiveUrl") urls.push(equals === -1 ? "" : decodeBinding(binding.slice(equals + 1)));
  }
  if (urls.length === 0) return { kind: "registry" };
  const url = urls.length === 1 ? (urls[0] as string | null) : null;
  return url === null
    ? { kind: "url", allowed: false, text: reference }
    : { kind: "url", allowed: isAllowedRegistryUrl(url), text: url };
}

/**
 * The source of a berry `resolution: "name@protocol:…"`. Only `workspace:`, `link:` and `portal:` are links, the last two
 * when the entry says `linkType: soft`, as yarn writes them: yarn works those out again on every install, but takes any
 * other soft entry as written and downloads it. A `patch:` is worked out again too, from its package's own entry.
 */
function berrySource(resolution: string, soft: boolean): LockSource {
  const name = nameOfSpec(resolution);
  let rest = name === null ? resolution : resolution.slice(name.length + 1);
  // A virtual package wraps the locator after `#`.
  if (rest.startsWith("virtual:")) {
    const hash = rest.indexOf("#");
    rest = hash === -1 ? rest : rest.slice(hash + 1);
  }
  const lower = rest.toLowerCase();
  if (lower.startsWith("npm:")) return npmSource(rest);
  if (lower.startsWith("patch:")) return { kind: "registry" };
  if (lower.startsWith("workspace:")) return { kind: "link", target: rest.slice("workspace:".length) };
  if (soft && (lower.startsWith("link:") || lower.startsWith("portal:"))) return { kind: "link" };
  return sourceOfResolved(rest);
}

/**
 * The package an entry installs and the other names its header gives it. Berry's `resolution` names the package; classic
 * has only the header, where an alias is `foo@npm:bar@^1`. (Berry writes every registry range as `npm:…`, so there a
 * header alone cannot tell an alias from a range.)
 */
function entryNames(specs: readonly string[], resolution: string | null): { name: string | null; aliases?: string[] } {
  const header = specs.map((spec) => ({ name: nameOfSpec(spec), spec }));
  const names = header.flatMap(({ name }) => (name === null ? [] : [name]));
  const first = header[0];
  const target =
    resolution !== null
      ? nameOfSpec(resolution)
      : first === undefined || first.name === null
        ? null
        : npmAliasTarget(first.spec.slice(first.name.length + 1));
  const name = target ?? first?.name ?? null;
  const aliases = [...new Set(names)].filter((other) => other !== name);
  return { name, ...(aliases.length === 0 ? {} : { aliases }) };
}

const METADATA = "__metadata";

/** The longest header yarn berry writes on one line with its colon; a longer one is `? header`, then a line with `:`. */
const MAX_INLINE_HEADER = 1024;

/** The escapes JSON has, which are the only ones yarn writes in a quoted text. */
const JSON_ESCAPE = /\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})/g;

/**
 * A berry yarn.lock, read as YAML, which is how yarn reads it (`parseYamlTree`: a header over 1,024 characters is an
 * explicit `?` key); `before` is its text up to `__metadata:`. Null for text outside the subset yarn writes, so nothing is
 * hidden behind a spelling only a yarn follows. Besides what `parseYamlTree` refuses, that is:
 *
 * - yarn classic's `yarn lockfile v1` comment before `__metadata`: berry then reads the file by another grammar.
 * - `__metadata` that is not the first key or no mapping. Yarn classic passes over a berry file only when it gets to a
 *   `__metadata` that is not empty; what stands before it, or all of it, is installed from its `resolved` fields.
 * - An entry with no `resolution`, or a field whose name is not letters only: js-yaml takes the fields under a `__proto__`
 *   key as the entry's own.
 * - An escape JSON does not have in a header, a field name or a `resolution`, and a `?` before a shorter header.
 */
function parseBerry(text: string, before: string): ParsedLockfile | null {
  if (/#\s+yarn\s+lockfile\s+v1/i.test(before)) return null;
  const root = parseYamlTree(text)?.children ?? null;
  const first = root === null ? undefined : [...root.keys()][0];
  if (root === null || first !== METADATA || !root.get(METADATA)?.children) return null;
  const lines = text.split("\n");
  const lineOf = (node: YamlNode) => lines[node.line - 1] as string;
  const hasOtherEscape = (node: YamlNode) => lineOf(node).replace(JSON_ESCAPE, "").includes("\\");
  const entries: LockEntry[] = [];
  const specs = new Set<string>();
  for (const [key, node] of root) {
    // Yarn splits a header at every comma.
    const header = key
      .split(",")
      .map((spec) => spec.trim())
      .filter((spec) => spec !== "");
    for (const spec of header) specs.add(spec);
    if (key === METADATA) continue;
    const fields = node.children ?? new Map<string, YamlNode>();
    const field = (name: string) => fields.get(name)?.value || null;
    const recorded = fields.get("resolution");
    if (lineOf(node).startsWith("?") && lineOf(node).length <= MAX_INLINE_HEADER + 2) return null;
    if (recorded === undefined || hasOtherEscape(node) || hasOtherEscape(recorded)) return null;
    const resolution = recorded.value;
    if (resolution === "" || resolution.includes("\\")) return null;
    for (const name of fields.keys()) if (!/^[A-Za-z]+$/.test(name)) return null;
    const source = berrySource(resolution, field("linkType") === "soft");
    const archive = source.kind === "url" && resolution.startsWith(`${nameOfSpec(resolution)}@npm:`);
    const names = [...new Set(header.map(nameOfSpec))].sort();
    entries.push({
      key,
      ...entryNames(header, resolution),
      version: field("version"),
      integrity: field("checksum"),
      source,
      ...(archive ? { locator: `${names.join()} ${resolution}` } : {}),
      line: node.line,
    });
  }
  return { ecosystem: "npm", format: "yarn-berry", entries, importers: null, specs, names: null };
}

/** A text yarn classic writes without quotes: it starts with a letter and holds none of the characters it quotes for. */
const CLASSIC_PLAIN = /(?!true|false)[A-Za-z][^\s:",\\[\]]*/y;

/** The classic token at `from`, a JSON string or plain text, and where it ends; null for anything else. */
function classicToken(text: string, from: number): { value: string; end: number } | null {
  if (text[from] !== '"') {
    CLASSIC_PLAIN.lastIndex = from;
    const value = CLASSIC_PLAIN.exec(text)?.[0];
    return value === undefined ? null : { value, end: from + value.length };
  }
  let end = from + 1;
  while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
  try {
    return { value: JSON.parse(text.slice(from, end + 1)) as string, end: end + 1 };
  } catch {
    return null;
  }
}

function skipSpaces(text: string, from: number): number {
  let at = from;
  while (text[at] === " ") at++;
  return at;
}

/** The specs of a classic header without its colon (`"a@^1", a@^1.2`); null when it is not written so. One pass. */
function classicHeader(text: string): string[] | null {
  const specs: string[] = [];
  for (let from = 0; ; ) {
    const token = classicToken(text, skipSpaces(text, from));
    if (token === null) return null;
    specs.push(token.value);
    const next = skipSpaces(text, token.end);
    if (next === text.length) return specs;
    if (text[next] !== ",") return null;
    from = next + 1;
  }
}

/** The value of a classic `key value` line without its indent; null when the line is not one such pair. */
function classicValue(text: string): string | null {
  const key = classicToken(text, 0);
  if (key === null || text[key.end] !== " ") return null;
  const value = classicToken(text, skipSpaces(text, key.end));
  return value?.end === text.length ? value.value : null;
}

/** The fields of a classic entry that are blocks of `key value` lines. */
const CLASSIC_BLOCKS = new Set(["dependencies", "optionalDependencies", "permissions", "prebuiltVariants"]);

/**
 * A classic (v1) yarn.lock, line by line: a header at column 0, its fields indented by two spaces (`key value`, or `key:`
 * before a block) and the `key value` lines of their blocks by four, which are only checked for their form. Yarn classic
 * ends an entry at a comment or a blank line and reads what its own grammar refuses as YAML; berry reads the file by a
 * third grammar, or as YAML when the `yarn lockfile v1` comment is not at its start. In the form yarn classic writes
 * all three read the same, so null for any other line, for a field given twice and for a field after a comment or a blank
 * line. Null too for a berry file that does not look like one (a `__metadata` header or a `resolution` field).
 */
function parseClassic(text: string): ParsedLockfile | null {
  const entries: LockEntry[] = [];
  const specs = new Set<string>();
  let current: { key: string; specs: string[]; line: number; fields: Map<string, string> } | null = null;
  /** What the next indented line may be: a field, a field or a line of the open block, or nothing. */
  let open: "fields" | "block" | null = null;
  const finish = () => {
    if (current === null) return;
    const resolved = current.fields.get("resolved");
    entries.push({
      key: current.key,
      ...entryNames(current.specs, null),
      version: current.fields.get("version") ?? null,
      integrity: current.fields.get("integrity") ?? null,
      source: resolved === undefined ? { kind: "registry" } : sourceOfResolved(resolved),
      line: current.line,
    });
  };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] as string;
    let end = raw.endsWith("\r") ? raw.length - 1 : raw.length;
    while (raw[end - 1] === " ") end--;
    const line = raw.slice(0, end);
    // Both yarns end a line at a lone CR, and YAML a comment too.
    if (line.includes("\r")) return null;
    if (line === "" || line.startsWith("#")) {
      open = null;
      continue;
    }
    const indent = skipSpaces(line, 0);
    const content = line.slice(indent);
    if (indent === 0) {
      finish();
      const header = content.endsWith(":") ? classicHeader(content.slice(0, -1)) : null;
      if (header === null || header.includes(METADATA)) return null;
      for (const spec of header) specs.add(spec);
      current = { key: content.slice(0, -1), specs: header, line: i + 1, fields: new Map() };
      open = "fields";
      continue;
    }
    if (indent === 4 && open === "block") {
      if (classicValue(content) === null) return null;
      continue;
    }
    const name = /^[A-Za-z]+/.exec(content)?.[0];
    if (current === null || open === null || indent !== 2 || name === undefined) return null;
    if (name === "resolution" || current.fields.has(name)) return null;
    const block = CLASSIC_BLOCKS.has(name) && content === `${name}:`;
    const value = block ? "" : content[name.length] === " " ? classicValue(content) : null;
    if (value === null) return null;
    current.fields.set(name, value);
    open = block ? "block" : "fields";
  }
  finish();
  if (entries.length === 0 && text.trim() !== "" && !text.includes("yarn lockfile")) return null;
  return { ecosystem: "npm", format: "yarn", entries, importers: null, specs, names: null };
}

/**
 * A yarn.lock, classic (v1) or berry (a `__metadata:` header). Each header starts an entry keyed by the header; its
 * fields give the version, the integrity (v1) or checksum (berry) and the source (`resolved` in v1, `resolution` in
 * berry). `specs` holds every `name@spec` a header names. Null when the file is not written as yarn writes one, so that
 * yarn may read what this reader does not: the check then names it unread and fails.
 */
export function parseYarnLock(text: string): ParsedLockfile | null {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const at = `\n${body}`.indexOf(`\n${METADATA}:`);
  return at === -1 ? parseClassic(body) : parseBerry(body, body.slice(0, at));
}
