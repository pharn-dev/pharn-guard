import { normalizePypiName } from "./names.js";
import { dirOf } from "./paths.js";
import { strip } from "./pythonText.js";
import { inPlainRange } from "./siblings.js";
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
   * Entries with the same key and version, or the same file (`hashed`), and an integrity that differs from the one at the
   * merge base (`comparedHash`), or with a file URL whose integrity does (an archive of a tool pnpm downloads itself): D04.
   */
  integrityChanged: LockEntry[];
  /** The same entries when they have no integrity any more, where the lockfile's format writes one: D04. */
  integrityLost: LockEntry[];
  /** The same entries when their integrity has only weaker algorithms than the merge base's: D04. */
  integrityWeaker: LockEntry[];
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

/** The algorithms of an SRI value, weakest first. A package manager checks a file by the strongest one it knows. */
const SRI_ALGORITHMS = ["md5", "sha1", "sha256", "sha384", "sha512"];

/** The strongest hashes of an SRI value and how strong they are: 0, and none, when it holds no algorithm of the list. */
function strongest(integrity: string): { strength: number; hashes: string[] } {
  let strength = 0;
  let hashes: string[] = [];
  for (const part of integrity.trim().split(/\s+/)) {
    const own = SRI_ALGORITHMS.indexOf(part.slice(0, part.indexOf("-")).toLowerCase()) + 1;
    if (own === 0 || own < strength) continue;
    if (own > strength) hashes = [];
    strength = own;
    hashes.push(part);
  }
  return { strength, hashes };
}

/** The integrity values the merge base has for one file. */
interface KnownHashes {
  values: Set<string>;
  algorithms: Set<string>;
  /** The strength of the strongest value (`strongest`), and every hash that is the strongest of its value. */
  strength: number;
  hashes: Set<string>;
  /** Whether an entry of the file has no integrity. */
  isBare: boolean;
}

const noHashes = (): KnownHashes => ({
  values: new Set(),
  algorithms: new Set(),
  strength: 0,
  hashes: new Set(),
  isBare: false,
});

function addHash(known: KnownHashes, integrity: string | null): KnownHashes {
  if (integrity === null) {
    known.isBare = true;
    return known;
  }
  known.values.add(integrity);
  known.algorithms.add(algorithms(integrity));
  const { strength, hashes } = strongest(integrity);
  known.strength = Math.max(known.strength, strength);
  for (const hash of hashes) known.hashes.add(hash);
  return known;
}

/**
 * What an integrity value is beside the known ones of a file. `other`: another value of the same algorithms, or another
 * hash of the strongest one beside weaker ones. `weaker`: only algorithms weaker than the known ones, or that no package
 * manager knows, so the old hash is not checked any more. Null for a known value and for a stronger algorithm.
 */
function comparedHash(known: KnownHashes, integrity: string): "other" | "weaker" | null {
  if (known.values.has(integrity)) return null;
  if (known.algorithms.has(algorithms(integrity))) return "other";
  if (known.strength === 0) return null;
  const { strength, hashes } = strongest(integrity);
  if (strength < known.strength) return "weaker";
  return strength === known.strength && hashes.some((hash) => !known.hashes.has(hash)) ? "other" : null;
}

/** What became of the hash of an entry the merge base had one for. */
type HashChange = "other" | "weaker" | "lost" | null;

/** What became of the integrity of a file URL both entries record. */
function archiveHash(old: LockEntry, entry: LockEntry): HashChange {
  if (old.artifacts === undefined || entry.artifacts === undefined) return null;
  const before = new Map(old.artifacts.map((artifact) => [artifact.url, artifact.integrity]));
  let found: HashChange = null;
  for (const { url, integrity } of entry.artifacts) {
    const was = before.get(url);
    if (was === undefined) continue;
    const change = integrity === undefined ? "lost" : comparedHash(addHash(noHashes(), was), integrity);
    if (change === "other") return change;
    found ??= change;
  }
  return found;
}

/** Whether the format writes an integrity for such an entry, so that one without it lost it. */
const needsHash = ({ source, hashOptional }: LockEntry): boolean =>
  hashOptional !== true && (source.kind === "registry" || source.kind === "url");

const isPublic = ({ source }: LockEntry): boolean =>
  source.kind === "registry" || (source.kind === "url" && source.allowed);

/**
 * The changes from the base lockfile (null for an added file) to the head one. An entry is compared with the base entry
 * of its key, or else of its `locator`: a yarn package whose header gained or lost a range was there already. Its
 * integrity is also compared with every one the base has for the same file, so a changed header, install path or peer
 * does not hide it. A range the base took from a public registry and that moved to an entry off it makes that entry new.
 */
export function lockChanges(base: ParsedLockfile | null, head: ParsedLockfile): LockChanges {
  const before = new Map<string, LockEntry>();
  const located = new Map<string, LockEntry>();
  const hashes = new Map<string, KnownHashes>();
  const publicRanges = new Set<string>();
  for (const entry of base?.entries ?? []) {
    if (!before.has(entry.key)) before.set(entry.key, entry);
    if (entry.locator !== undefined) located.set(entry.locator, entry);
    if (isPublic(entry)) for (const range of entry.ranges ?? []) publicRanges.add(range);
    if (entry.hashed === undefined) continue;
    hashes.set(entry.hashed, addHash(hashes.get(entry.hashed) ?? noHashes(), entry.integrity));
  }
  const ofFile = (entry: LockEntry) => (entry.hashed === undefined ? undefined : hashes.get(entry.hashed));
  const out: LockChanges = {
    added: [],
    changed: [],
    sourceNew: [],
    integrityChanged: [],
    integrityLost: [],
    integrityWeaker: [],
  };
  const hashChange = (entry: LockEntry, old: LockEntry | undefined): HashChange => {
    const sameVersion = old !== undefined && old.version !== null && old.version === entry.version;
    const known = ofFile(entry);
    const { integrity } = entry;
    const archive = sameVersion ? archiveHash(old, entry) : null;
    if (integrity !== null) {
      const own =
        sameVersion && old.integrity !== null ? comparedHash(addHash(noHashes(), old.integrity), integrity) : null;
      const ofKnown = known === undefined ? null : comparedHash(known, integrity);
      return own === "other" || ofKnown === "other" ? "other" : (own ?? ofKnown ?? archive);
    }
    if (!needsHash(entry)) return archive;
    // Where the source moved too, D05 judges the new one: only a hash of the same file is lost.
    const isSameFile = sameVersion && (sourceText(old) === sourceText(entry) || old.hashed === entry.hashed);
    const had = isSameFile ? old.integrity !== null : known !== undefined && known.values.size > 0 && !known.isBare;
    return had ? "lost" : archive;
  };
  for (const entry of head.entries) {
    const byKey = before.get(entry.key);
    const old = byKey ?? (entry.locator === undefined ? undefined : located.get(entry.locator));
    const hash = hashChange(entry, old);
    if (hash === "other") out.integrityChanged.push(entry);
    if (hash === "lost") out.integrityLost.push(entry);
    if (hash === "weaker") out.integrityWeaker.push(entry);
    if (old === undefined) {
      out.added.push(entry);
      out.sourceNew.push(entry);
      continue;
    }
    const sourceMoved = sourceText(old) !== sourceText(entry);
    const same = old.key === entry.key && old.version === entry.version && old.integrity === entry.integrity;
    if (!same || sourceMoved || hash !== null) out.changed.push(entry);
    const leftPublic =
      byKey === undefined && !isPublic(entry) && entry.ranges?.some((range) => publicRanges.has(range)) === true;
    if (sourceMoved || leftPublic) out.sourceNew.push(entry);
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

/** The override that removes a dependency. */
const REMOVED = "-";

/** A specifier with `tool:` spelled `runtime:`: the same request, and pnpm writes the second in the lockfile. */
const runtimeSpelled = (spec: string | undefined): string | undefined => spec?.trim().replace(/^tool:/, "runtime:");

/**
 * Whether the head lockfile records a manifest dependency as declared: the importer's specifier equals the spec
 * (package-lock.json v2+, pnpm) or that of a pnpm override of the dependency, a header names `name@spec` (yarn; berry
 * also `name@npm:spec`, and a relative path bound to this manifest's own workspace), or the normalized name is resolved (poetry, uv). Null when the format cannot tell (package-lock.json v1, a missing importer).
 * `project` is the name and version the manifest gives itself: a pnpm override `parent>name` counts only where `parent`
 * is that name, with the version certainly in its range when it has one (`inPlainRange`).
 */
export function recordsDependency(
  lock: ParsedLockfile,
  rel: string,
  dep: ManifestDependency,
  project: { name: string; version: string | null } | null = null,
): boolean | null {
  if (lock.ecosystem === "pypi") return lock.names === null ? null : lock.names.has(normalizePypiName(dep.name));
  if (lock.importers !== null) {
    const importer = lock.importers.get(rel);
    if (importer === undefined) return null;
    const recorded = importer.get(dep.name);
    if (runtimeSpelled(recorded) === runtimeSpelled(dep.spec)) return true;
    const value = recorded?.trim() ?? REMOVED;
    if (lock.overrideSpecs?.get(dep.name)?.has(value) === true) return true;
    if (project === null) return false;
    return (lock.parentOverrideSpecs?.get(dep.name) ?? []).some(
      ({ parent, range, spec }) =>
        parent === project.name &&
        spec === value &&
        (range === null || (project.version !== null && inPlainRange(project.version, range))),
    );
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
