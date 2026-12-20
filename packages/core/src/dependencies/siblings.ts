import { parseSettingsJson } from "../policy/settings/json.js";
import { isReportableNpmName, normalizePypiName } from "./names.js";
import { membersOf } from "./npmManifest.js";
import { dirOf, joinPath } from "./paths.js";
import { parseTomlDocument, valueAt } from "./toml.js";
import type { ParsedLockfile } from "./types.js";
import { nameOfSpec } from "./yarnLock.js";

/** What one lockfile says about workspace links, with every directory relative to the repository root. */
export interface WorkspaceLinks {
  /** The directories the lockfile lists as its own packages, its own directory included. */
  members: ReadonlySet<string>;
  /** Package name → the directories its links point at. */
  links: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The names the lockfile installs from anywhere but a link it can place: a link with no readable target, and every name
   * of a link entry that goes by more than one, included.
   */
  copies: ReadonlySet<string>;
}

/** The longest directory a link is resolved from, in characters: no real path is longer, and each link costs its length. */
const MAX_DIRECTORY = 4096;

/**
 * The directory a lockfile link names, relative to `from`, as a repo-relative path (`""` for the root). Null when it
 * leaves the repository, is not a plain relative path or starts from a directory over `MAX_DIRECTORY`: such a link
 * proves nothing.
 */
export function siblingDirectory(from: string, link: string): string | null {
  if (link === "" || link.startsWith("/") || link.includes("\\") || link.includes(":")) return null;
  if (from.length > MAX_DIRECTORY) return null;
  let ups = 0;
  const parts: string[] = [];
  for (const part of link.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) ups++;
  }
  let dir = from;
  for (; ups > 0; ups--) {
    if (dir === "") return null;
    dir = dirOf(dir);
  }
  return parts.length === 0 ? dir : joinPath(dir, parts.join("/"));
}

const NODE_MODULES = "node_modules/";
const WORKSPACE = "@workspace:";

/**
 * Whether npm writes a `packages` key this way: no backslash, no empty or `.` segment, and `..` only at the start (a link
 * outside the lockfile's directory). npm resolves every other spelling to a path the reader does not see.
 */
function isWrittenKey(key: string): boolean {
  if (key === "") return true;
  if (key.includes("\\")) return false;
  let down = false;
  for (const part of key.split("/")) {
    if (part === "" || part === "." || (part === ".." && down)) return false;
    if (part !== "..") down = true;
  }
  return true;
}

/** Whether a yarn berry header spec names its package as `name@range`; `__metadata` is the file's own header. */
function isWrittenSpec(spec: string): boolean {
  if (spec === "__metadata") return true;
  const name = nameOfSpec(spec);
  return name !== null && isReportableNpmName(name);
}

/** Whether every key that says what the lockfile installs was read for what its package manager takes it for. */
function isReadAsWritten(lock: ParsedLockfile): boolean {
  if (lock.unfollowed === true) return false;
  if (lock.format === "package-lock") {
    return (
      lock.entries.every((entry) => isWrittenKey(entry.key)) && [...(lock.importers?.keys() ?? [])].every(isWrittenKey)
    );
  }
  return lock.format !== "yarn-berry" || [...(lock.specs ?? [])].every(isWrittenSpec);
}

/**
 * The workspace links of a lockfile at `lockPath`, read once so a lookup by name costs the same for any lockfile. Null
 * when a package-lock.json key, a yarn berry header or field, or a pnpm importer is spelled in a way the reader does not
 * follow: the package manager may then install something the links do not show, so the lockfile proves no link.
 */
export function workspaceLinks(lockPath: string, lock: ParsedLockfile): WorkspaceLinks | null {
  if (!isReadAsWritten(lock)) return null;
  const lockDir = dirOf(lockPath);
  const members = new Set([lockDir]);
  const links = new Map<string, Set<string>>();
  const copies = new Set<string>(lock.unlinked);
  const nameOf = (name: string) => (lock.ecosystem === "pypi" ? normalizePypiName(name) : name);
  const member = (link: string) => {
    const dir = siblingDirectory(lockDir, link);
    if (dir !== null) members.add(dir);
  };
  const addLink = (name: string, from: string, link: string | undefined) => {
    const dir = link === undefined ? null : siblingDirectory(from, link);
    if (dir === null) {
      copies.add(name);
      return;
    }
    const known = links.get(name);
    if (known === undefined) links.set(name, new Set([dir]));
    else known.add(dir);
  };
  for (const dir of lock.importers?.keys() ?? []) member(dir);
  for (const spec of lock.specs ?? []) {
    const at = spec.indexOf(WORKSPACE);
    if (at > 0) member(spec.slice(at + WORKSPACE.length));
  }
  for (const entry of lock.entries) {
    const names = new Set<string>();
    for (const name of [entry.name, ...(entry.aliases ?? [])]) if (name !== null) names.add(nameOf(name));
    // A package-lock.json entry may carry another `name` than the one its path is required by.
    const at = lock.format === "package-lock" ? entry.key.lastIndexOf(NODE_MODULES) : -1;
    if (at !== -1) names.add(entry.key.slice(at + NODE_MODULES.length));
    const link = entry.source.kind === "link" ? entry.source : null;
    // uv lists its members only as packages whose source is their directory.
    if (lock.format === "uv" && link?.target !== undefined) member(link.target);
    // A link that goes by two names does not show which package it installs, so it proves nothing for either.
    if (link !== null && names.size === 1) for (const name of names) addLink(name, lockDir, link.target);
    else for (const name of names) copies.add(name);
  }
  for (const [importer, names] of lock.links ?? []) {
    const from = importer === "" ? lockDir : siblingDirectory(lockDir, importer);
    for (const [name, link] of names) addLink(name, from ?? lockDir, from === null ? undefined : link);
  }
  return { members, links, copies };
}

/** The name and version a package.json or pyproject.toml gives its own package (`[project]`, else poetry's table). */
export function manifestIdentity(
  format: "package-json" | "pyproject",
  text: string,
): { name: string; version: string | null } | null {
  if (format === "package-json") {
    const parsed = parseSettingsJson(text, { jsonc: false });
    const root = parsed.ok ? membersOf(parsed.value) : null;
    const name = root?.get("name")?.value;
    const version = root?.get("version")?.value;
    if (name?.type !== "string") return null;
    return { name: name.value, version: version?.type === "string" ? version.value : null };
  }
  const document = parseTomlDocument(text);
  if (document === null) return null;
  const name = valueAt(document.root, ["project", "name"]) ?? valueAt(document.root, ["tool", "poetry", "name"]);
  return name?.type === "string" ? { name: normalizePypiName(name.value), version: null } : null;
}

/** `a.b.c` as three numbers; null for anything else (a prerelease, build metadata, a leading zero, a huge number). */
function plainVersion(text: string): [number, number, number] | null {
  const parts = text.split(".");
  if (parts.length !== 3) return null;
  const numbers = parts.map((part) => {
    if (part === "" || part.length > 15 || (part.length > 1 && part.startsWith("0"))) return -1;
    for (let i = 0; i < part.length; i++) if (part.charCodeAt(i) < 0x30 || part.charCodeAt(i) > 0x39) return -1;
    return Number(part);
  });
  return numbers.includes(-1) ? null : (numbers as [number, number, number]);
}

/** The longest version npm reads. */
const MAX_VERSION = 256;

/** One dot part of a prerelease or of build metadata: letters, digits and `-`, not empty. */
function isVersionPart(part: string): boolean {
  for (let i = 0; i < part.length; i++) {
    const c = part.charCodeAt(i);
    const ok = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d;
    if (!ok) return false;
  }
  return part !== "";
}

/** Whether `text` is a full version: `a.b.c`, then an optional `-` prerelease and an optional `+` build metadata. */
function isVersion(text: string): boolean {
  if (text.length > MAX_VERSION) return false;
  const plus = text.indexOf("+");
  const main = plus === -1 ? text : text.slice(0, plus);
  const dash = main.indexOf("-");
  const core = dash === -1 ? main : main.slice(0, dash);
  const tails = [...(plus === -1 ? [] : [text.slice(plus + 1)]), ...(dash === -1 ? [] : [main.slice(dash + 1)])];
  return plainVersion(core) !== null && tails.every((tail) => tail.split(".").every(isVersionPart));
}

/**
 * Whether an npm version is certainly in a range: the exact version after an optional `^`, `~` or `>=`, or an `a.b.c`
 * version against `*`, no range, `a.b.c`, `^a.b.c`, `~a.b.c` or `>=a.b.c`. False for every other range, which may still
 * hold it, and for a version that is not a full one (`latest`, `1.2`), which as a range may be a tag: the caller then
 * treats the package as one the registry could supply.
 */
export function inPlainRange(version: string, spec: string): boolean {
  if (!isVersion(version)) return false;
  const range = spec.trim();
  const operator = [">=", "^", "~"].find((prefix) => range.startsWith(prefix)) ?? "";
  const bound = range.slice(operator.length).trim();
  if (bound === version) return true;
  const have = plainVersion(version);
  if (have === null) return false;
  if (range === "" || range === "*") return true;
  const low = plainVersion(bound);
  if (low === null || operator === "") return false;
  const first = have.findIndex((part, i) => part !== low[i]);
  if (first === -1) return true;
  if ((have[first] as number) < (low[first] as number)) return false;
  if (operator === ">=") return true;
  // `~` keeps major and minor; `^` keeps everything up to the first part that is not zero.
  const fixed = operator === "~" ? 1 : low[0] > 0 ? 0 : low[1] > 0 ? 1 : 2;
  return first > fixed;
}
