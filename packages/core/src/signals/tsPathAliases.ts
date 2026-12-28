import type { DiffFile } from "../diff/unified.js";
import { type JsonMember, parseSettingsJson } from "../policy/settings/json.js";
import { sourceLanguage } from "../sourceLanguage.js";
import { isTestFile } from "../testFiles.js";

/** At most this many keys in `compilerOptions.paths`; more leaves the whole alias map unreadable. */
const MAX_PATH_PATTERNS = 1000;
/** At most this many UTF-16 code units in `baseUrl`, a pattern key or a substitution. */
const MAX_PATTERN_CHARS = 1000;
/** Cap on memoized specifier lookups per parsed alias table, to bound memory. */
const MAX_LOOKUP_CACHE = 10_000;

const DRIVE_LETTER = /^[A-Za-z]:/;

/**
 * The module names Node builds in that need no `node:` prefix (`builtinModules` of Node 24; its deprecated internals such
 * as `_http_agent` are left to `resolveAliasUncached`). An import of one loads the built-in whatever `baseUrl` says, so it never names a file
 * of that name, such as a `src/path.ts` under `baseUrl: "src"`. One string, not a list, to keep the Action's bundle small.
 */
const NODE_BUILTIN_MODULES: ReadonlySet<string> = new Set(
  "assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib".split(
    " ",
  ),
);

interface WildcardEntry {
  prefix: string;
  suffix: string;
  target: string;
  order: number;
}

interface RadixEdge {
  label: string;
  node: RadixNode;
}

/** A node of a compressed trie; `id` is its index among the trie's nodes. */
interface RadixNode {
  id: number;
  edges: Map<number, RadixEdge>;
}

interface RadixTrie {
  root: RadixNode;
  size: number;
}

/** A wildcard pattern by the trie nodes its prefix and its reversed suffix end at. */
interface IndexedWildcard {
  prefixNode: number;
  suffixNode: number;
  /** The prefix and suffix lengths together: the shortest specifier the pattern can match. */
  length: number;
  entry: { prefix: string; suffix: string; target: string };
}

/**
 * `wildcards` indexed for lookup: a trie of the prefixes, a trie of the reversed suffixes, and the patterns grouped by
 * the node their prefix ends at, each group in file order.
 */
interface WildcardIndex {
  prefixes: RadixTrie;
  suffixes: RadixTrie;
  byPrefix: Map<number, IndexedWildcard[]>;
}

/**
 * The usable path-alias table parsed from a root `tsconfig.json` at the merge base: its `paths` and its `baseUrl`.
 * `baseDir` is the repository-relative `baseUrl` (or `""` for the root); `exact` holds patterns without `*`;
 * `wildcards` holds patterns with one `*`, sorted by descending prefix length (ties in file order). Each pattern keeps
 * only its first substitution.
 */
export interface TsPathAliases {
  baseDir: string;
  exact: Map<string, string>;
  wildcards: Array<{ prefix: string; suffix: string; target: string }>;
  /**
   * Set when a specifier no pattern matches is a path under `baseDir`, as TypeScript reads it (CORE-1648): the config has
   * its own `baseUrl`, and no `paths` entry was skipped (a skipped one might have matched the specifier).
   */
  bare?: boolean;
  /**
   * The index of `wildcards` that `aliasPath` uses: one walk from each end of the specifier, at most
   * `MAX_PATTERN_CHARS` code units each, then a constant-time check of each pattern whose prefix starts the specifier,
   * whatever prefixes and suffixes the patterns share. Without it, `wildcards` is scanned with `startsWith` and
   * `endsWith`.
   */
  index?: WildcardIndex;
  /** Per-table memoization cache for `aliasPath` (bounded to `MAX_LOOKUP_CACHE`). */
  cache?: Map<string, { path: string; directory: boolean } | null>;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || DRIVE_LETTER.test(path);
}

/** A specifier relative to the importing file: exactly `.` or `..`, or one starting `./` or `../`. */
export function isRelativeSpecifier(specifier: string): boolean {
  return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

function joinRepoPath(dir: string, rel: string): string | null {
  const parts = dir === "" ? [] : dir.split("/").filter((s) => s !== "" && s !== ".");
  const resolved: string[] = [];
  for (const part of [...parts, ...rel.replaceAll("\\", "/").split("/")]) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join("/");
}

function reverseString(text: string): string {
  let out = "";
  for (let i = text.length - 1; i >= 0; i--) out += text[i];
  return out;
}

/** Adds `key` to the trie and returns the id of the node it ends at (the root for the empty key). */
function radixInsert(trie: RadixTrie, key: string): number {
  const newNode = (): RadixNode => ({ id: trie.size++, edges: new Map() });
  let node = trie.root;
  let pos = 0;
  while (pos < key.length) {
    const code = key.charCodeAt(pos);
    const edge = node.edges.get(code);
    if (edge === undefined) {
      const child = newNode();
      node.edges.set(code, { label: key.slice(pos), node: child });
      return child.id;
    }
    const label = edge.label;
    const limit = Math.min(label.length, key.length - pos);
    let common = 1;
    while (common < limit && label.charCodeAt(common) === key.charCodeAt(pos + common)) common++;
    if (common === label.length) {
      node = edge.node;
      pos += common;
      continue;
    }
    const mid = newNode();
    mid.edges.set(label.charCodeAt(common), { label: label.slice(common), node: edge.node });
    edge.label = label.slice(0, common);
    edge.node = mid;
    pos += common;
    if (pos === key.length) return mid.id;
    const leaf = newNode();
    mid.edges.set(key.charCodeAt(pos), { label: key.slice(pos), node: leaf });
    return leaf.id;
  }
  return node.id;
}

/**
 * The ids of the trie nodes whose string is a prefix of `text` (`fromEnd`: whose string, reversed, is a suffix of it),
 * the root first, then by increasing length. One walk down the trie: at most the length of its longest key in code
 * units.
 */
function radixWalk(trie: RadixTrie, text: string, fromEnd: boolean): number[] {
  const at = (offset: number) => text.charCodeAt(fromEnd ? text.length - 1 - offset : offset);
  const seen = [trie.root.id];
  let node = trie.root;
  let pos = 0;
  while (pos < text.length) {
    const edge = node.edges.get(at(pos));
    if (edge === undefined) break;
    const label = edge.label;
    if (pos + label.length > text.length) break;
    let i = 1;
    while (i < label.length && label.charCodeAt(i) === at(pos + i)) i++;
    if (i < label.length) break;
    pos += label.length;
    node = edge.node;
    seen.push(node.id);
  }
  return seen;
}

/** Indexes `sorted` (the `wildcards` order) by the trie nodes of each prefix and reversed suffix. */
function buildWildcardIndex(sorted: ReadonlyArray<{ prefix: string; suffix: string; target: string }>): WildcardIndex {
  const prefixes: RadixTrie = { root: { id: 0, edges: new Map() }, size: 1 };
  const suffixes: RadixTrie = { root: { id: 0, edges: new Map() }, size: 1 };
  const byPrefix = new Map<number, IndexedWildcard[]>();
  for (const entry of sorted) {
    const pattern: IndexedWildcard = {
      prefixNode: radixInsert(prefixes, entry.prefix),
      suffixNode: radixInsert(suffixes, reverseString(entry.suffix)),
      length: entry.prefix.length + entry.suffix.length,
      entry,
    };
    const group = byPrefix.get(pattern.prefixNode);
    if (group === undefined) byPrefix.set(pattern.prefixNode, [pattern]);
    else group.push(pattern);
  }
  return { prefixes, suffixes, byPrefix };
}

/**
 * The first pattern in `wildcards` order (longest prefix, then file order) that `specifier` matches: its prefix starts
 * the specifier, its suffix ends it, and the two fit without overlapping. One walk of each trie, then a constant-time
 * check of each pattern whose prefix starts the specifier, longest prefix first: the work does not depend on how the
 * patterns share prefixes or suffixes.
 */
function matchWildcardIndex(
  specifier: string,
  index: WildcardIndex,
): { prefix: string; suffix: string; target: string } | undefined {
  const prefixes = radixWalk(index.prefixes, specifier, false);
  const suffixes = new Set(radixWalk(index.suffixes, specifier, true));
  for (let i = prefixes.length - 1; i >= 0; i--) {
    for (const pattern of index.byPrefix.get(prefixes[i] as number) ?? []) {
      if (pattern.length <= specifier.length && suffixes.has(pattern.suffixNode)) return pattern.entry;
    }
  }
  return undefined;
}

/**
 * Parses `compilerOptions.paths` and `compilerOptions.baseUrl` from the root `tsconfig.json` text (JSONC).
 * Returns `null` when the file is absent, not JSONC, or cannot be trusted on its own: wrong types for the root,
 * `compilerOptions`, `paths` or `baseUrl`; `extends` without own `paths` or own `baseUrl`; a `baseUrl` that is
 * absolute, too long or climbs out of the repository root; more than 1,000 pattern keys; or neither a usable entry nor
 * a usable `baseUrl` alone (`bare`: an own `baseUrl` with every `paths` entry usable, or with no `paths` entry).
 * Bad individual entries (empty or >1,000 code units, >1 `*` in the key or first substitution, non-string-array value,
 * absolute or root-escaping first substitution) are skipped one at a time. Only the first substitution of each key is
 * kept. Pure text only: no I/O.
 */
export function parseTsPathAliases(text: string | undefined): TsPathAliases | null {
  if (text === undefined) return null;
  const parsed = parseSettingsJson(text, { jsonc: true });
  if (!parsed.ok || parsed.value.type !== "object") return null;

  const hasExtends = parsed.value.members.has("extends");
  const compilerOptions = parsed.value.members.get("compilerOptions");
  if (compilerOptions === undefined || compilerOptions.value.type !== "object") return null;

  const paths = compilerOptions.value.members.get("paths")?.value;
  // With no own `paths`, an extended config may set them, and they come before `baseUrl`.
  if (paths === undefined && hasExtends) return null;
  if (paths !== undefined && paths.type !== "object") return null;
  const patterns: Map<string, JsonMember> = paths?.members ?? new Map();
  if (patterns.size > MAX_PATH_PATTERNS) return null;

  const baseUrlMember = compilerOptions.value.members.get("baseUrl");
  let baseDir = "";
  if (baseUrlMember === undefined) {
    if (hasExtends) return null;
  } else {
    if (baseUrlMember.value.type !== "string") return null;
    const rawBase = baseUrlMember.value.value;
    if (rawBase.length > MAX_PATTERN_CHARS || isAbsolutePath(rawBase)) return null;
    const joined = joinRepoPath("", rawBase);
    if (joined === null) return null;
    baseDir = joined;
  }

  const exact = new Map<string, string>();
  const entries: WildcardEntry[] = [];
  let order = 0;

  for (const [pattern, member] of patterns) {
    if (pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS) continue;
    const patternStar = pattern.indexOf("*");
    if (patternStar !== -1 && pattern.indexOf("*", patternStar + 1) !== -1) continue;

    if (member.value.type !== "array" || member.value.items.length === 0) continue;
    if (!member.value.items.every((item) => item.type === "string")) continue;

    const target = (member.value.items[0] as { type: "string"; value: string }).value;
    if (target.length > MAX_PATTERN_CHARS || isAbsolutePath(target)) continue;
    const targetStar = target.indexOf("*");
    if (targetStar !== -1 && target.indexOf("*", targetStar + 1) !== -1) continue;
    const unstarred = targetStar === -1 ? target : target.slice(0, targetStar) + target.slice(targetStar + 1);
    if (joinRepoPath(baseDir, unstarred) === null) continue;

    if (patternStar === -1) {
      exact.set(pattern, target);
    } else {
      entries.push({
        prefix: pattern.slice(0, patternStar),
        suffix: pattern.slice(patternStar + 1),
        target,
        order: order++,
      });
    }
  }

  const bare = baseUrlMember !== undefined && exact.size + entries.length === patterns.size;
  if (exact.size + entries.length === 0 && !bare) return null;
  entries.sort((a, b) => b.prefix.length - a.prefix.length || a.order - b.order);
  const wildcards = entries.map(({ prefix, suffix, target }) => ({ prefix, suffix, target }));
  return {
    baseDir,
    exact,
    wildcards,
    bare,
    ...(wildcards.length === 0 ? {} : { index: buildWildcardIndex(wildcards) }),
    cache: new Map(),
  };
}

function resolveAliasUncached(specifier: string, aliases: TsPathAliases): { path: string; directory: boolean } | null {
  let substituted = aliases.exact.get(specifier);
  if (substituted === undefined && aliases.wildcards.length > 0) {
    let matchedEntry: { prefix: string; suffix: string; target: string } | undefined;
    if (aliases.index !== undefined) {
      matchedEntry = matchWildcardIndex(specifier, aliases.index);
    } else {
      for (const entry of aliases.wildcards) {
        if (
          specifier.length >= entry.prefix.length + entry.suffix.length &&
          specifier.startsWith(entry.prefix) &&
          specifier.endsWith(entry.suffix)
        ) {
          matchedEntry = entry;
          break;
        }
      }
    }
    if (matchedEntry !== undefined) {
      const matched = specifier.slice(matchedEntry.prefix.length, specifier.length - matchedEntry.suffix.length);
      const star = matchedEntry.target.indexOf("*");
      substituted =
        star === -1
          ? matchedEntry.target
          : `${matchedEntry.target.slice(0, star)}${matched}${matchedEntry.target.slice(star + 1)}`;
    }
  }
  if (substituted === undefined) {
    // A pattern that matches wins even when its target is missing: only an unmatched name is looked up under `baseUrl`.
    // The regex holds names with a scheme (`node:fs`, `data:…`, `https://…`), which never load a file under `baseUrl`,
    // Node's deprecated internals (`_http_agent`, `_stream_wrap`), which it still loads, and names with a backslash:
    // TypeScript reads `.\cart` as relative to the importing file, and Node reads no backslash as a separator.
    if (!aliases.bare || /^([^/]*:|_(http|stream|tls)_)|\\/.test(specifier) || NODE_BUILTIN_MODULES.has(specifier))
      return null;
    substituted = specifier;
  }
  const normalized = substituted.replaceAll("\\", "/");
  if (isAbsolutePath(normalized)) return null;
  const path = joinRepoPath(aliases.baseDir, normalized);
  if (path === null) return null;
  const last = normalized.slice(normalized.lastIndexOf("/") + 1);
  return { path, directory: last === "" || last === "." || last === ".." };
}

/**
 * Resolves a non-relative module specifier through `aliases` to a repository-relative path and directory flag, or
 * `null` when the specifier is relative or rooted (`/x`, `\x`, `C:x`, which TypeScript never maps through `paths`),
 * unmatched, or its substitution is absolute or climbs out of the root.
 * Exact keys win first; otherwise the wildcard with the longest prefix (ties in file order). With `bare`, a specifier no
 * pattern matches is a path under `baseDir`, unless Node builds a module of that name in. The
 * path need not exist: a package name gives one too, and the caller counts it only when it names a file it knows.
 */
export function aliasPath(specifier: string, aliases: TsPathAliases): { path: string; directory: boolean } | null {
  if (specifier === "" || isRelativeSpecifier(specifier) || isAbsolutePath(specifier)) return null;
  const cache = aliases.cache;
  if (cache !== undefined) {
    const cached = cache.get(specifier);
    if (cached !== undefined) return cached;
  }
  const result = resolveAliasUncached(specifier, aliases);
  if (cache !== undefined && cache.size < MAX_LOOKUP_CACHE) {
    cache.set(specifier, result);
  }
  return result;
}

/** Whether a diff adds, modifies or renames at least one JS/TS test file (so TI12 may inspect JS/TS mocks). */
export function diffHasJsTsTestFile(diff: readonly DiffFile[]): boolean {
  return diff.some((file) => {
    if (file.status === "deleted") return false;
    const language = sourceLanguage(file.path);
    return (language === "ts" || language === "js") && isTestFile(file.path);
  });
}
