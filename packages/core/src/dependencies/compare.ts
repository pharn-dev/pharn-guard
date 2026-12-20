import { normalizePypiName } from "./names.js";
import { dirOf } from "./paths.js";
import { strip } from "./pythonText.js";
import type {
  LockEntry,
  LockSource,
  ManifestDependency,
  ParsedLockfile,
  ParsedManifest,
  UnlistedDependency,
} from "./types.js";

/** The key a manifest dependency is compared by: its section and name (for an override, its whole selector). */
const depKey = (dep: ManifestDependency) => `${dep.section}\u0000${dep.key ?? dep.name}`;

/** Everything that says what a dependency installs: its spec, and the whole text where a variable is filled in. */
const sourceOf = (dep: ManifestDependency) => `${strip(dep.spec)}\u0000${dep.variable ?? ""}`;

/** Whether two declarations of one dependency install the same. */
export const sameSource = (a: ManifestDependency, b: ManifestDependency) => sourceOf(a) === sourceOf(b);

/** What a pull request changed in one manifest: dependencies added, changed (another spec) and removed. */
export interface ManifestChanges {
  added: ManifestDependency[];
  changed: ManifestDependency[];
  removed: ManifestDependency[];
  /**
   * Each of `changed` → the dependency the base manifest declared under the same key: the one with the same source when a
   * requirements file lists a name more than once (one line per marker), else the last.
   */
  was: ReadonlyMap<ManifestDependency, ManifestDependency>;
}

/** The changes from the base manifest (null for an added file) to the head one. */
export function manifestChanges(base: ParsedManifest | null, head: ParsedManifest): ManifestChanges {
  const before = new Map<string, ManifestDependency>();
  const bySource = new Map<string, ManifestDependency>();
  const sourceKey = (dep: ManifestDependency) => `${depKey(dep)}\u0000${sourceOf(dep)}`;
  for (const dep of base?.deps ?? []) {
    before.set(depKey(dep), dep);
    bySource.set(sourceKey(dep), dep);
  }
  const added: ManifestDependency[] = [];
  const was = new Map<ManifestDependency, ManifestDependency>();
  const seen = new Set<string>();
  for (const dep of head.deps) {
    const key = depKey(dep);
    seen.add(key);
    const old = before.get(key);
    if (old === undefined) added.push(dep);
    else if (!sameSource(old, dep)) was.set(dep, bySource.get(sourceKey(dep)) ?? old);
  }
  const removed = [...before.entries()].filter(([key]) => !seen.has(key)).map(([, dep]) => dep);
  return { added, changed: [...was.keys()], removed, was };
}

/** Where an entry is downloaded from: its source, and the file URLs a uv.lock records for it (CORE-9 R4.8). */
const sourceText = (entry: LockEntry) => {
  const source: LockSource = entry.source;
  const text = "text" in source ? `${source.kind}:${source.text}` : source.kind;
  const artifacts = (entry.artifacts ?? []).map((artifact) => `\n${artifact.kind}:${artifact.url}`).join("");
  return `${text}${artifacts}`;
};

/** What a pull request changed in one lockfile. */
export interface LockChanges {
  /** Entries whose key is new at HEAD. */
  added: LockEntry[];
  /** Entries that were there and whose version, integrity, source or yarn berry header changed. */
  changed: LockEntry[];
  /** Entries whose source or uv artifact URLs changed (a subset of `changed`) or that are new: the ones D05 judges. */
  sourceNew: LockEntry[];
  /**
   * Entries with the same key and version, or the same file (`hashed`), and an integrity of the same algorithm that
   * differs, or with a file URL whose integrity does (an archive of a tool pnpm downloads itself): D04.
   */
  integrityChanged: LockEntry[];
}

/** The hash algorithms of an integrity value: SRI prefixes (`sha512-`), a berry cache key (`10c0/`), or none. */
function algorithms(integrity: string): string {
  return integrity
    .trim()
    .split(/\s+/)
    .map((part) => {
      const dash = part.indexOf("-");
      const slash = part.indexOf("/");
      if (dash > 0 && (slash === -1 || dash < slash)) return part.slice(0, dash);
      if (slash > 0) return part.slice(0, slash);
      return "";
    })
    .sort()
    .join(" ");
}

/** Whether two integrity values of the same algorithms differ; false when one is missing. */
const integrityMoved = (old: string | null | undefined, now: string | null | undefined): boolean =>
  typeof old === "string" && typeof now === "string" && old !== now && algorithms(old) === algorithms(now);

/** Whether a file URL both entries record has another integrity. */
function artifactMoved(old: LockEntry, entry: LockEntry): boolean {
  if (old.artifacts === undefined || entry.artifacts === undefined) return false;
  const before = new Map(old.artifacts.map((artifact) => [artifact.url, artifact.integrity]));
  return entry.artifacts.some((artifact) => integrityMoved(before.get(artifact.url), artifact.integrity));
}

/** The integrity values the merge base has for one file, and their algorithms. */
interface KnownHashes {
  values: Set<string>;
  algorithms: Set<string>;
}

/**
 * The changes from the base lockfile (null for an added file) to the head one. An entry is compared with the base entry
 * of its key, or else of its `locator`: a yarn package whose header gained or lost a range was there already. Its
 * integrity is also compared with every one the base has for the same file, so a changed header does not hide it.
 */
export function lockChanges(base: ParsedLockfile | null, head: ParsedLockfile): LockChanges {
  const before = new Map<string, LockEntry>();
  const located = new Map<string, LockEntry>();
  const hashes = new Map<string, KnownHashes>();
  for (const entry of base?.entries ?? []) {
    if (!before.has(entry.key)) before.set(entry.key, entry);
    if (entry.locator !== undefined) located.set(entry.locator, entry);
    if (entry.hashed === undefined || entry.integrity === null) continue;
    const known = hashes.get(entry.hashed) ?? { values: new Set(), algorithms: new Set() };
    known.values.add(entry.integrity);
    known.algorithms.add(algorithms(entry.integrity));
    hashes.set(entry.hashed, known);
  }
  const otherHash = (entry: LockEntry): boolean => {
    const known = entry.hashed === undefined || entry.integrity === null ? undefined : hashes.get(entry.hashed);
    const integrity = entry.integrity ?? "";
    return known !== undefined && !known.values.has(integrity) && known.algorithms.has(algorithms(integrity));
  };
  const out: LockChanges = { added: [], changed: [], sourceNew: [], integrityChanged: [] };
  for (const entry of head.entries) {
    const old = before.get(entry.key) ?? (entry.locator === undefined ? undefined : located.get(entry.locator));
    if (old === undefined) {
      out.added.push(entry);
      out.sourceNew.push(entry);
      if (otherHash(entry)) out.integrityChanged.push(entry);
      continue;
    }
    const sourceMoved = sourceText(old) !== sourceText(entry);
    const archiveMoved = artifactMoved(old, entry);
    const same = old.key === entry.key && old.version === entry.version && old.integrity === entry.integrity;
    if (!same || sourceMoved || archiveMoved) out.changed.push(entry);
    if (sourceMoved) out.sourceNew.push(entry);
    const sameVersion = old.version !== null && old.version === entry.version;
    if ((sameVersion && (archiveMoved || integrityMoved(old.integrity, entry.integrity))) || otherHash(entry)) {
      out.integrityChanged.push(entry);
    }
  }
  return out;
}

/** For an entry of a lockfile, whether the `resolutions` beside that lockfile replace a dependency the entry names. */
export type IsReplaced = (entry: LockEntry) => (dep: UnlistedDependency) => boolean;

/**
 * The dependencies only an entry names (`unlisted`) that yarn installs at HEAD and did not at the merge base, where the
 * same package named none like it or `resolutions` replaced it. A package is the same under another header or version.
 */
export function newUnlisted(
  base: { lock: ParsedLockfile | null; isReplaced: IsReplaced },
  head: { lock: ParsedLockfile; isReplaced: IsReplaced },
): UnlistedDependency[] {
  // An entry's name can be as long as the file, so it is looked up once for all its dependencies.
  const id = (dep: UnlistedDependency) => `${dep.name}@${dep.spec}`;
  const had = new Map<string | null, Set<string>>();
  for (const entry of base.lock?.entries ?? []) {
    if (entry.unlisted === undefined) continue;
    const isReplaced = base.isReplaced(entry);
    const known = had.get(entry.name) ?? new Set();
    for (const dep of entry.unlisted) if (!isReplaced(dep)) known.add(id(dep));
    had.set(entry.name, known);
  }
  return head.lock.entries.flatMap((entry) => {
    if (entry.unlisted === undefined) return [];
    const isReplaced = head.isReplaced(entry);
    const known = had.get(entry.name);
    return entry.unlisted.filter((dep) => !isReplaced(dep) && known?.has(id(dep)) !== true);
  });
}

/** A manifest's directory relative to a lockfile's directory (`""` for the same one); null when it is not below it. */
export function relativeDir(lockPath: string, manifestPath: string): string | null {
  const lockDir = dirOf(lockPath);
  const manifestDir = dirOf(manifestPath);
  if (lockDir === manifestDir) return "";
  if (lockDir === "") return manifestDir;
  return manifestDir.startsWith(`${lockDir}/`) ? manifestDir.slice(lockDir.length + 1) : null;
}

/**
 * Whether a lockfile governs a manifest: always when they share a directory; for a lockfile in an ancestor directory,
 * when it lists the manifest's directory as an importer (package-lock.json v2+, pnpm) or a workspace (yarn berry). A
 * classic yarn.lock and a package-lock.json v1 in an ancestor never record their workspaces, so they do not count; null
 * when the ancestor lockfile could not be read.
 */
export function governs(lockPath: string, lock: ParsedLockfile | null, manifestPath: string): boolean | null {
  const rel = relativeDir(lockPath, manifestPath);
  if (rel === null) return false;
  if (rel === "") return true;
  if (lock === null) return null;
  if (lock.importers !== null) return lock.importers.has(rel);
  if (lock.format === "yarn-berry" && lock.specs !== null) {
    for (const spec of lock.specs) if (spec.endsWith(`@workspace:${rel}`)) return true;
  }
  return false;
}

/** A specifier with `tool:` spelled `runtime:`: the same request, and pnpm writes the second in the lockfile. */
const runtimeSpelled = (spec: string | undefined): string | undefined => spec?.trim().replace(/^tool:/, "runtime:");

/**
 * Whether the head lockfile records a manifest dependency as declared: the importer's specifier equals the spec
 * (package-lock.json v2+, pnpm), a header names `name@spec` (yarn; berry also `name@npm:spec`, and a relative path bound
 * to this manifest's own workspace), or the normalized name is resolved (poetry, uv). Null when the format cannot tell (package-lock.json v1, a missing importer).
 */
export function recordsDependency(lock: ParsedLockfile, rel: string, dep: ManifestDependency): boolean | null {
  if (lock.ecosystem === "pypi") return lock.names === null ? null : lock.names.has(normalizePypiName(dep.name));
  if (lock.importers !== null) {
    const importer = lock.importers.get(rel);
    if (importer === undefined) return null;
    return runtimeSpelled(importer.get(dep.name)) === runtimeSpelled(dep.spec);
  }
  if (lock.specs !== null) {
    const spec = dep.spec.trim();
    if (lock.specs.has(`${dep.name}@${spec}`)) return true;
    if (lock.format !== "yarn-berry") return false;
    if (lock.specs.has(`${dep.name}@npm:${spec}`)) return true;
    if (dep.kind !== "file" && !spec.toLowerCase().startsWith("patch:")) return false;
    const workspace = `@workspace:${rel === "" ? "." : rel}`;
    for (const locator of lock.bound?.get(`${dep.name}@${spec}`) ?? []) if (locator.endsWith(workspace)) return true;
    return false;
  }
  return null;
}
