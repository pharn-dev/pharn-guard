import { parseSettingsJson } from "../policy/settings/json.js";
import { normalizePypiName } from "./names.js";
import { membersOf } from "./npmManifest.js";
import { dirOf } from "./paths.js";
import { parseTomlDocument, valueAt } from "./toml.js";
import type { ParsedLockfile } from "./types.js";

/** What one lockfile says about workspace links, with every directory relative to the repository root. */
export interface WorkspaceLinks {
  /** The directories the lockfile lists as its own packages, its own directory included. */
  members: ReadonlySet<string>;
  /** Package name → the directories its links point at. */
  links: ReadonlyMap<string, ReadonlySet<string>>;
  /** The names the lockfile installs from anywhere but a link it can place, a link with no readable target included. */
  copies: ReadonlySet<string>;
}

/**
 * The directory a lockfile link names, relative to `from`, as a repo-relative path (`""` for the root). Null when it
 * leaves the repository or is not a plain relative path: such a link proves nothing.
 */
export function siblingDirectory(from: string, link: string): string | null {
  if (link === "" || link.startsWith("/") || link.includes("\\") || link.includes(":")) return null;
  const parts = from === "" ? [] : from.split("/");
  for (const part of link.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

const NODE_MODULES = "node_modules/";
const WORKSPACE = "@workspace:";

/** The workspace links of a lockfile at `lockPath`, read once so a lookup by name costs the same for any lockfile. */
export function workspaceLinks(lockPath: string, lock: ParsedLockfile): WorkspaceLinks {
  const lockDir = dirOf(lockPath);
  const members = new Set([lockDir]);
  const links = new Map<string, Set<string>>();
  const copies = new Set<string>();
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
    if (entry.source.kind === "link") {
      if (entry.name !== null) addLink(nameOf(entry.name), lockDir, entry.source.target);
      // uv lists its members only as packages whose source is their directory.
      if (lock.format === "uv" && entry.source.target !== undefined) member(entry.source.target);
      continue;
    }
    for (const name of [entry.name, ...(entry.aliases ?? [])]) if (name !== null) copies.add(nameOf(name));
    // A package-lock.json entry may carry another `name` than the one its path is required by.
    const at = lock.format === "package-lock" ? entry.key.lastIndexOf(NODE_MODULES) : -1;
    if (at !== -1) copies.add(entry.key.slice(at + NODE_MODULES.length));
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

/**
 * Whether an npm version is certainly in a range: the exact version after an optional `^`, `~` or `>=`, or an `a.b.c`
 * version against `*`, no range, `a.b.c`, `^a.b.c`, `~a.b.c` or `>=a.b.c`. False for every other range, which may still
 * hold it: the caller then treats the package as one the registry could supply.
 */
export function inPlainRange(version: string, spec: string): boolean {
  if (version === "") return false;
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
