import type { DiffFile } from "../diff/unified.js";
import { parseSettingsJson } from "../policy/settings/json.js";
import { sourceLanguage } from "../sourceLanguage.js";
import { isTestFile } from "../testFiles.js";

/** At most this many keys in `compilerOptions.paths`; more leaves the whole alias map unreadable. */
const MAX_PATH_PATTERNS = 1000;
/** At most this many UTF-16 code units in `baseUrl`, a pattern key or a substitution. */
const MAX_PATTERN_CHARS = 1000;
/** Cap on memoized specifier lookups per parsed alias table, to bound memory. */
const MAX_LOOKUP_CACHE = 10_000;

const DRIVE_LETTER = /^[A-Za-z]:/;

interface WildcardEntry {
  prefix: string;
  suffix: string;
  target: string;
  order: number;
}

interface RadixEdge<V> {
  label: string;
  node: RadixNode<V>;
}

interface RadixNode<V> {
  value?: V;
  edges: Map<number, RadixEdge<V>>;
}

interface PrefixBucket {
  empty?: WildcardEntry;
  suffixes?: RadixNode<WildcardEntry>;
}

/**
 * The usable path-alias table parsed from a root `tsconfig.json` at the merge base.
 * `baseDir` is the repository-relative `baseUrl` (or `""` for the root); `exact` holds patterns without `*`;
 * `wildcards` holds patterns with one `*`, sorted by descending prefix length (ties in file order). Each pattern keeps
 * only its first substitution.
 */
export interface TsPathAliases {
  baseDir: string;
  exact: Map<string, string>;
  wildcards: Array<{ prefix: string; suffix: string; target: string }>;
  /** Compressed prefix trie indexing `wildcards` for O(specifier.length) matching. */
  prefixTrie?: RadixNode<PrefixBucket>;
  /** Per-table memoization cache for `aliasPath` (bounded to `MAX_LOOKUP_CACHE`). */
  cache?: Map<string, { path: string; directory: boolean } | null>;
}

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\") || DRIVE_LETTER.test(path);
}

function isRelativeSpecifier(specifier: string): boolean {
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

function radixInsert<V>(root: RadixNode<V>, key: string, merge: (existing: V | undefined) => V): void {
  let node = root;
  let pos = 0;
  while (pos < key.length) {
    const code = key.charCodeAt(pos);
    const edge = node.edges.get(code);
    if (edge === undefined) {
      const child: RadixNode<V> = { edges: new Map() };
      node.edges.set(code, { label: key.slice(pos), node: child });
      node = child;
      break;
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
    const mid: RadixNode<V> = { edges: new Map() };
    mid.edges.set(label.charCodeAt(common), { label: label.slice(common), node: edge.node });
    edge.label = label.slice(0, common);
    edge.node = mid;
    node = mid;
    pos += common;
    if (pos < key.length) {
      const leaf: RadixNode<V> = { edges: new Map() };
      mid.edges.set(key.charCodeAt(pos), { label: key.slice(pos), node: leaf });
      node = leaf;
      break;
    }
  }
  node.value = merge(node.value);
}

function buildPrefixTrie(entries: readonly WildcardEntry[]): RadixNode<PrefixBucket> {
  const root: RadixNode<PrefixBucket> = { edges: new Map() };
  for (const entry of entries) {
    radixInsert(root, entry.prefix, (existing) => {
      const bucket: PrefixBucket = existing ?? {};
      if (entry.suffix === "") {
        if (bucket.empty === undefined || entry.order < bucket.empty.order) bucket.empty = entry;
      } else {
        if (bucket.suffixes === undefined) bucket.suffixes = { edges: new Map() };
        radixInsert(bucket.suffixes, reverseString(entry.suffix), (prev) =>
          prev === undefined || entry.order < prev.order ? entry : prev,
        );
      }
      return bucket;
    });
  }
  return root;
}

function matchSuffix(specifier: string, prefixLen: number, bucket: PrefixBucket): WildcardEntry | undefined {
  let best = bucket.empty;
  const suffixes = bucket.suffixes;
  if (suffixes === undefined) return best;
  const maxLen = specifier.length - prefixLen;
  let node: RadixNode<WildcardEntry> = suffixes;
  let matchedLen = 0;
  while (matchedLen < maxLen) {
    const edge = node.edges.get(specifier.charCodeAt(specifier.length - 1 - matchedLen));
    if (edge === undefined) break;
    const label = edge.label;
    if (matchedLen + label.length > maxLen) break;
    let ok = true;
    for (let i = 1; i < label.length; i++) {
      if (specifier.charCodeAt(specifier.length - 1 - matchedLen - i) !== label.charCodeAt(i)) {
        ok = false;
        break;
      }
    }
    if (!ok) break;
    matchedLen += label.length;
    node = edge.node;
    if (node.value !== undefined && (best === undefined || node.value.order < best.order)) {
      best = node.value;
    }
  }
  return best;
}

function matchWildcardTrie(specifier: string, root: RadixNode<PrefixBucket>): WildcardEntry | undefined {
  const hits: Array<{ bucket: PrefixBucket; prefixLen: number }> = [];
  let node = root;
  let pos = 0;
  if (node.value !== undefined) hits.push({ bucket: node.value, prefixLen: 0 });
  while (pos < specifier.length) {
    const edge = node.edges.get(specifier.charCodeAt(pos));
    if (edge === undefined || !specifier.startsWith(edge.label, pos)) break;
    pos += edge.label.length;
    node = edge.node;
    if (node.value !== undefined) hits.push({ bucket: node.value, prefixLen: pos });
  }
  for (let i = hits.length - 1; i >= 0; i--) {
    const hit = hits[i] as { bucket: PrefixBucket; prefixLen: number };
    const found = matchSuffix(specifier, hit.prefixLen, hit.bucket);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Parses `compilerOptions.paths` and `compilerOptions.baseUrl` from the root `tsconfig.json` text (JSONC).
 * Returns `null` when the file is absent, not JSONC, or cannot be trusted on its own: wrong types for the root,
 * `compilerOptions`, `paths` or `baseUrl`; `extends` without own `paths` or own `baseUrl`; a `baseUrl` that is
 * absolute, too long or climbs out of the repository root; more than 1,000 pattern keys; or no usable entries left.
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

  const pathsMember = compilerOptions.value.members.get("paths");
  if (pathsMember === undefined || pathsMember.value.type !== "object") return null;
  if (pathsMember.value.members.size > MAX_PATH_PATTERNS) return null;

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

  for (const [pattern, member] of pathsMember.value.members) {
    if (pattern.length === 0 || pattern.length > MAX_PATTERN_CHARS) continue;
    const patternStar = pattern.indexOf("*");
    if (patternStar !== -1 && pattern.indexOf("*", patternStar + 1) !== -1) continue;

    if (member.value.type !== "array" || member.value.items.length === 0) continue;
    if (!member.value.items.every((item) => item.type === "string")) continue;

    const target = (member.value.items[0] as { type: "string"; value: string }).value;
    if (target.length > MAX_PATTERN_CHARS || isAbsolutePath(target)) continue;
    const targetStar = target.indexOf("*");
    if (targetStar !== -1 && target.indexOf("*", targetStar + 1) !== -1) continue;
    if (joinRepoPath(baseDir, targetStar === -1 ? target : target.replace("*", "")) === null) continue;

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

  if (exact.size === 0 && entries.length === 0) return null;
  const prefixTrie = entries.length === 0 ? undefined : buildPrefixTrie(entries);
  entries.sort((a, b) => b.prefix.length - a.prefix.length || a.order - b.order);
  const wildcards = entries.map(({ prefix, suffix, target }) => ({ prefix, suffix, target }));
  return {
    baseDir,
    exact,
    wildcards,
    ...(prefixTrie === undefined ? {} : { prefixTrie }),
    cache: new Map(),
  };
}

function resolveAliasUncached(specifier: string, aliases: TsPathAliases): { path: string; directory: boolean } | null {
  let substituted = aliases.exact.get(specifier);
  if (substituted === undefined && aliases.wildcards.length > 0) {
    let matchedEntry: { prefix: string; suffix: string; target: string } | undefined;
    if (aliases.prefixTrie !== undefined) {
      matchedEntry = matchWildcardTrie(specifier, aliases.prefixTrie);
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
  if (substituted === undefined) return null;
  const normalized = substituted.replaceAll("\\", "/");
  if (isAbsolutePath(normalized)) return null;
  const path = joinRepoPath(aliases.baseDir, normalized);
  if (path === null) return null;
  const last = normalized.slice(normalized.lastIndexOf("/") + 1);
  return { path, directory: last === "" || last === "." || last === ".." };
}

/**
 * Resolves a non-relative module specifier through `aliases` to a repository-relative path and directory flag, or
 * `null` when the specifier is relative, unmatched, or its substitution is absolute or climbs out of the root.
 * Exact keys win first; otherwise the wildcard with the longest prefix (ties in file order).
 */
export function aliasPath(specifier: string, aliases: TsPathAliases): { path: string; directory: boolean } | null {
  if (specifier === "" || isRelativeSpecifier(specifier)) return null;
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
