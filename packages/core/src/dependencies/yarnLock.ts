import { parseYamlTree, type YamlNode } from "./pnpmLock.js";
import {
  classifyNpmSpec,
  isOffRegistry,
  JSR_REGISTRY_URL,
  npmAliasTarget,
  sourceOfResolved,
  splitSpec,
} from "./specs.js";
import type { LockEntry, LockSource, ParsedLockfile, UnlistedDependency } from "./types.js";
import { isAllowedRegistryUrl, isPlainRegistryUrl, REGISTRY_HOSTS } from "./urls.js";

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

/** The bindings of a berry reference or range (`…::name=value&…`), decoded; null for a part that cannot be. */
function bindingsOf(text: string): Array<{ name: string | null; value: string | null }> {
  const at = text.indexOf("::");
  if (at === -1) return [];
  return text
    .slice(at + 2)
    .split("&")
    .map((binding) => {
      const equals = binding.indexOf("=");
      return equals === -1
        ? { name: decodeBinding(binding), value: "" }
        : { name: decodeBinding(binding.slice(0, equals)), value: decodeBinding(binding.slice(equals + 1)) };
    });
}

/**
 * The source of a berry `npm:` reference: the registry, unless its bindings (`npm:1.0.0::__archiveUrl=https%3A…`) hold an
 * `__archiveUrl`, which yarn downloads instead of asking the registry. It writes one for a registry whose tarball paths
 * are not `/<name>/-/<name>-<version>.tgz` (GitHub Packages). The URL is judged like any resolved URL; one that cannot
 * be decoded, is given twice or is no URL (a path, which yarn never writes) is on no allowed registry.
 */
function npmSource(reference: string): LockSource {
  const urls = bindingsOf(reference).filter(({ name }) => name === "__archiveUrl");
  if (urls.length === 0) return { kind: "registry" };
  const url = urls.length === 1 ? (urls[0]?.value ?? null) : null;
  return url === null
    ? { kind: "url", allowed: false, text: reference }
    : { kind: "url", allowed: isAllowedRegistryUrl(url), text: url };
}

/**
 * The source of a berry `resolution: "name@protocol:…"`. Only `workspace:`, `link:` and `portal:` are links, the last two
 * when the entry says `linkType: soft`, as yarn writes them: yarn works those out again on every install, but takes any
 * other soft entry as written and downloads it. A `patch:` is worked out again too, from its package's own entry. A
 * `jsr:` package comes from the archive URL yarn records for it; without one, from JSR's registry.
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
  if (lower.startsWith("jsr:")) {
    const source = npmSource(rest);
    return source.kind === "registry" ? { kind: "url", allowed: false, text: JSR_REGISTRY_URL } : source;
  }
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

/** The blocks of an entry whose packages yarn installs with it. */
const DEPENDENCY_BLOCKS = new Set(["dependencies", "optionalDependencies"]);

/** A dependency an entry names by a source off every npm registry; null for one from a registry. */
function offRegistryDependency(name: string, spec: string, line: number): UnlistedDependency | null {
  const { kind, allowedUrl, url = spec.trim() } = classifyNpmSpec(spec);
  const onRegistry = allowedUrl === true && isPlainRegistryUrl(url, REGISTRY_HOSTS.npm);
  if (kind === "registry" || !isOffRegistry(kind, onRegistry)) return null;
  return { name, spec, kind, ...(kind === "url" ? { url } : {}), line };
}

/** Gives each entry the dependencies of `named` the lockfile has no entry for, so no other entry is judged for them. */
function addUnlisted(
  named: ReadonlyMap<LockEntry, UnlistedDependency[]>,
  listedFor: (entry: LockEntry) => (dep: UnlistedDependency) => boolean,
): void {
  for (const [entry, deps] of named) {
    if (deps.length === 0) continue;
    const isListed = listedFor(entry);
    const unlisted = deps.filter((dep) => !isListed(dep));
    if (unlisted.length > 0) entry.unlisted = unlisted;
  }
}

/** One full semver version, as yarn reads it: a longer number or text, or a leading zero, is none. */
const VERSION_PART = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][\\dA-Za-z-]*)";
const FULL_VERSION = new RegExp(
  `^(?:0|[1-9]\\d{0,14})(?:\\.(?:0|[1-9]\\d{0,14})){2}(?:-${VERSION_PART}(?:\\.${VERSION_PART})*)?(?:\\+[\\dA-Za-z-]+(?:\\.[\\dA-Za-z-]+)*)?$`,
);
const MAX_VERSION = 256;

/** The full version an `npm:` or `jsr:` reference names (its bindings left out); null when it names none. */
function versionOf(reference: string): string | null {
  const version = /^(?:npm|jsr):([^:]*)(?:::|$)/.exec(reference)?.[1] ?? "";
  return version.length <= MAX_VERSION && FULL_VERSION.test(version) ? version : null;
}

/** The https references yarn takes for an archive or a git repository. */
const FETCHED_URL =
  /^https?:(?:[^?]*\.(?:tgz|tar\.gz)(?:\?.*)?|[^#]+\.git(?:#.*)?|\/\/github\.com\/[\w.-]+\/[\w.-]+(?:#.*)?)$/s;

/**
 * Whether yarn installs a berry entry from its `resolution`. It drops every other one on each install and resolves the
 * header again: a `workspace:`, `link:`, `portal:`, `patch:` or `virtual:` one, and one it cannot read, such as an `npm:`
 * one with no full version. An entry from git or a path counts too, since D05 judges it for that source.
 */
function isKept(reference: string, source: LockSource): boolean {
  if (/^(?:npm|jsr):/i.test(reference)) return versionOf(reference) !== null;
  if (source.kind === "url") return FETCHED_URL.test(reference);
  return source.kind === "git" || source.kind === "file";
}

/** The specs of a berry header as yarn splits it: at every comma, with the spaces beside it and nothing else cut. */
function headerSpecs(key: string): string[] {
  const parts = key.split(",");
  const specs = parts.map((part, i) => {
    let start = 0;
    let end = part.length;
    if (i > 0) while (part[start] === " ") start++;
    if (i < parts.length - 1) while (end > start && part[end - 1] === " ") end--;
    return part.slice(start, end);
  });
  return specs.filter((spec) => spec !== "");
}

/** What `trim()` cuts and YAML keeps as text: yarn and this reader would see two different names or URLs. */
export const UNICODE_BLANK = /[\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

/** What yarn binds a path to: it looks one up as `name@spec::locator=` and the encoded resolution of the entry naming it. */
const LOCATOR = "::locator=";

/** A resolution as `LOCATOR` gives it; null when it cannot be encoded. */
function encodedLocator(resolution: string): string | null {
  try {
    return encodeURIComponent(resolution);
  } catch {
    return null;
  }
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
 * - An escape JSON does not have in a header, a field name, a `resolution` or a dependency, any backslash a dependency
 *   then holds, and a `?` before a shorter header.
 * - A blank other than a space, a tab or a line end (`UNICODE_BLANK`).
 */
function parseBerry(text: string, before: string): ParsedLockfile | null {
  if (/#\s+yarn\s+lockfile\s+v1/i.test(before) || UNICODE_BLANK.test(text)) return null;
  const root = parseYamlTree(text)?.children ?? null;
  const first = root === null ? undefined : [...root.keys()][0];
  if (root === null || first !== METADATA || !root.get(METADATA)?.children) return null;
  const lines = text.split("\n");
  const lineOf = (node: YamlNode) => lines[node.line - 1] as string;
  const hasOtherEscape = (node: YamlNode) => lineOf(node).replace(JSON_ESCAPE, "").includes("\\");
  const entries: LockEntry[] = [];
  const specs = new Set<string>();
  const bound = new Map<string, Set<string>>();
  const named = new Map<LockEntry, UnlistedDependency[]>();
  /** The specs of the entries yarn resolves again from their header (`isKept`). */
  const dropped = new Set<string>();
  /** For each `name@spec` a header binds, what it is bound to as written, and whether yarn keeps every such entry. */
  const paths = new Map<string, Map<string, boolean>>();
  for (const [key, node] of root) {
    const header = headerSpecs(key);
    for (const spec of header) {
      specs.add(spec);
      const locators = bindingsOf(spec).flatMap(({ name, value }) =>
        name === "locator" && value !== null ? [value] : [],
      );
      if (locators.length === 0) continue;
      const range = spec.slice(0, spec.indexOf("::"));
      const known = bound.get(range) ?? new Set();
      for (const locator of locators) known.add(locator);
      bound.set(range, known);
    }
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
    const reference = resolution.slice((nameOfSpec(resolution) ?? "").length + 1);
    const kept = isKept(reference, source);
    for (const spec of header) {
      if (!kept) dropped.add(spec);
      // An encoded locator holds no colon, so the last one is yarn's.
      const at = spec.lastIndexOf(LOCATOR);
      if (at === -1) continue;
      const range = spec.slice(0, at);
      const locators = paths.get(range) ?? new Map<string, boolean>();
      const locator = spec.slice(at + LOCATOR.length);
      paths.set(range, locators.set(locator, kept && locators.get(locator) !== false));
    }
    const names = [...new Set(header.map(nameOfSpec))].sort();
    // An npm range in the header of a `jsr:` entry now installs from another registry.
    const sameRegistry =
      !reference.startsWith("jsr:") || header.every((spec) => splitSpec(spec)?.spec.startsWith("jsr:"));
    const archive = source.kind === "url" && versionOf(reference) !== null && sameRegistry;
    const entry: LockEntry = {
      key,
      ...entryNames(header, resolution),
      version: field("version"),
      integrity: field("checksum"),
      source,
      resolution,
      ranges: header,
      // yarn downloads a package for other systems only there, and may then have no checksum to write.
      ...(fields.has("conditions") ? { hashOptional: true as const } : {}),
      ...(archive ? { locator: `${names.join()} ${resolution}` } : {}),
      ...(source.kind === "link" ? {} : { hashed: berryHashed(resolution, reference, source) }),
      line: node.line,
    };
    entries.push(entry);
    // yarn works a link out again from its manifest, and takes the dependencies of every other entry as written.
    if (source.kind === "link") continue;
    const deps: UnlistedDependency[] = [];
    for (const block of DEPENDENCY_BLOCKS) {
      const listed = fields.get(block);
      if (listed !== undefined && listed.children === null && listed.value !== "") return null;
      let line = 0;
      for (const [name, dep] of listed?.children ?? []) {
        // Every dependency of a flow mapping is on one line.
        if (dep.line !== line && hasOtherEscape(dep)) return null;
        line = dep.line;
        if (dep.children !== null || `${name}${dep.value}`.includes("\\")) return null;
        const off = offRegistryDependency(name, dep.value, dep.line);
        if (off !== null) deps.push(off);
      }
    }
    named.set(entry, deps);
  }
  // yarn looks a dependency up by its spec as written, and one with a path by the spec bound to the entry that names it.
  // It resolves a `link:` or `portal:` header again to the same directory. A resolution can be as long as the file, so it
  // is encoded once for all the dependencies of its entry.
  addUnlisted(named, ({ resolution }) => {
    const locator = encodedLocator(resolution ?? "");
    return (dep) => {
      const spec = `${dep.name}@${dep.spec}`;
      if (dep.kind !== "file") return specs.has(spec) && !dropped.has(spec);
      const kept = locator === null ? undefined : paths.get(spec)?.get(locator);
      return kept === true || (kept === false && /^(?:link|portal):/.test(dep.spec));
    };
  });
  return { ecosystem: "npm", format: "yarn-berry", entries, importers: null, specs, names: null, bound };
}

/**
 * What a berry entry's checksum is the hash of, however its header changes: the package and version for one from a public
 * registry (a `patch:` is another file), else the resolution.
 */
function berryHashed(resolution: string, reference: string, source: LockSource): string {
  const version = versionOf(reference);
  const isPublic = source.kind === "registry" || (source.kind === "url" && source.allowed);
  return isPublic && version !== null ? `${nameOfSpec(resolution)}@${version}` : resolution;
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

/** A classic `key value` line without its indent; null when the line is not one such pair. */
function classicPair(text: string): { key: string; value: string } | null {
  const key = classicToken(text, 0);
  if (key === null || text[key.end] !== " ") return null;
  const value = classicToken(text, skipSpaces(text, key.end));
  return value?.end === text.length ? { key: key.value, value: value.value } : null;
}

/**
 * A `name@spec` as yarn classic splits it: at the first `@` after the first character. It joins the two parts of a
 * dependency first, so a name that holds an `@` gives the spec its start.
 */
function classicDependency(text: string, line: number): UnlistedDependency | null {
  const at = text.indexOf("@", 1);
  return at === -1 ? null : offRegistryDependency(text.slice(0, at), text.slice(at + 1), line);
}

/**
 * The source of a classic entry: its `resolved`, or what its header names when there is none, or when that is a path,
 * which yarn installs whatever `resolved` says; `link:` is a link, as in berry. Null for a header that names two sources
 * then, and beside a `resolved` for a path with another spec and for a link: yarn writes none of them.
 */
function classicSource(specs: readonly string[], resolved: string | undefined): LockSource | null {
  const source: LockSource = resolved === undefined ? { kind: "registry" } : sourceOfResolved(resolved);
  const off = specs.flatMap((spec) => classicDependency(spec, 0) ?? []);
  const [first] = resolved === undefined ? off : off.filter((dep) => dep.kind === "file");
  if (first === undefined || source.kind === "file") return source;
  if (off.some((dep) => dep.spec !== first.spec)) return null;
  const isLink = first.spec.startsWith("link:");
  if (resolved !== undefined && (isLink || off.length < specs.length)) return null;
  if (isLink) return { kind: "link" };
  return first.kind === "url"
    ? { kind: "url", allowed: false, text: first.url ?? first.spec }
    : { kind: first.kind, text: first.spec };
}

/** What a classic entry's integrity is the hash of: the file, by its path on a public registry, else by its whole URL. */
function classicHashed(resolved: string, source: LockSource): string {
  const file = resolved.trim().split("#", 1)[0] as string;
  if (source.kind !== "url" || !source.allowed) return file;
  return (file.slice(file.indexOf("://") + 3).split("?", 1)[0] as string).replace(/^[^/]*/, "");
}

/** The fields of a classic entry that are blocks of `key value` lines. */
const CLASSIC_BLOCKS = new Set(["dependencies", "optionalDependencies", "permissions", "prebuiltVariants"]);

/**
 * A classic (v1) yarn.lock, line by line: a header at column 0, its fields indented by two spaces (`key value`, or `key:`
 * before a block) and the `key value` lines of their blocks by four. Yarn classic installs the dependencies an entry names
 * as written, also with `--frozen-lockfile`, and an entry with no `resolved` from its header. Yarn classic
 * ends an entry at a comment or a blank line and reads what its own grammar refuses as YAML; berry reads the file by a
 * third grammar, or as YAML when the `yarn lockfile v1` comment is not at its start. In the form yarn classic writes
 * all three read the same, so null for any other line, for a field given twice and for a field after a comment or a blank
 * line. Null too for a berry file that does not look like one (a `__metadata` header or a `resolution` field).
 */
function parseClassic(text: string): ParsedLockfile | null {
  const entries: LockEntry[] = [];
  const specs = new Set<string>();
  const named = new Map<LockEntry, UnlistedDependency[]>();
  type Current = {
    key: string;
    specs: string[];
    line: number;
    fields: Map<string, string>;
    deps: UnlistedDependency[];
  };
  let current: Current | null = null;
  let block = "";
  /** What the next indented line may be: a field, a field or a line of the open block, or nothing. */
  let open: "fields" | "block" | null = null;
  /** Adds the open entry; false when its source cannot be told. */
  const finish = (): boolean => {
    if (current === null) return true;
    const header = current.specs;
    const resolved = current.fields.get("resolved");
    const source = classicSource(header, resolved);
    if (source === null) return false;
    const version = current.fields.get("version") ?? null;
    // A range added to the header of a package asked for by its URL is a new way to install it.
    const ranges = resolved !== undefined && header.every((spec) => classicDependency(spec, 0) === null);
    const names = [...new Set(header.map(nameOfSpec))].sort();
    const entry: LockEntry = {
      key: current.key,
      ...entryNames(header, null),
      version,
      integrity: current.fields.get("integrity") ?? null,
      source,
      ranges: header,
      ...(ranges ? { locator: `${names.join()} ${version} ${resolved}` } : {}),
      ...(resolved === undefined ? {} : { hashed: classicHashed(resolved, source) }),
      line: current.line,
    };
    entries.push(entry);
    named.set(entry, current.deps);
    return true;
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
      if (!finish()) return null;
      const header = content.endsWith(":") ? classicHeader(content.slice(0, -1)) : null;
      if (header === null || header.includes(METADATA)) return null;
      for (const spec of header) specs.add(spec);
      current = { key: content.slice(0, -1), specs: header, line: i + 1, fields: new Map(), deps: [] };
      open = "fields";
      continue;
    }
    if (indent === 4 && open === "block") {
      const pair = classicPair(content);
      if (pair === null) return null;
      const off = DEPENDENCY_BLOCKS.has(block) ? classicDependency(`${pair.key}@${pair.value}`, i + 1) : null;
      if (off !== null) current?.deps.push(off);
      continue;
    }
    const name = /^[A-Za-z]+/.exec(content)?.[0];
    if (current === null || open === null || indent !== 2 || name === undefined) return null;
    if (name === "resolution" || current.fields.has(name)) return null;
    const opens = CLASSIC_BLOCKS.has(name) && content === `${name}:`;
    const value = opens ? "" : content[name.length] === " " ? (classicPair(content)?.value ?? null) : null;
    if (value === null) return null;
    current.fields.set(name, value);
    open = opens ? "block" : "fields";
    block = name;
  }
  if (!finish()) return null;
  addUnlisted(
    named,
    () =>
      ({ name, spec }) =>
        specs.has(`${name}@${spec}`),
  );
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
