import type { DiffFile } from "../diff/unified.js";
import type { Message } from "../report.js";
import type { TestSourceDropReason, TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit, cutCodePoints, detailWithPath, MAX_DETAIL_CHARS } from "../text.js";
import {
  governs,
  type IsReplaced,
  lockChanges,
  manifestChanges,
  newUnlisted,
  recordsDependency,
  relativeDir,
  sameSource,
} from "./compare.js";
import { changedLinkedLockfiles } from "./lockfileLinks.js";
import {
  type AddedDependency,
  type DependencyLookups,
  dependenciesByLookup,
  type GoverningLock,
  mayBeYarnClassic,
  newLookupNames,
  type PlannedLookup,
  planLookups,
} from "./lookup.js";
import { checkIncompleteMessage, dependencySignalMessages, lookupUnavailableMessage } from "./messages.js";
import { isReportableName, isReportableVersion, normalizePypiName } from "./names.js";
import { parseNpmLock } from "./npmLock.js";
import {
  isOverrideSection,
  isTreeSection,
  PACKAGE_EXTENSIONS,
  parseNpmManifest,
  resolutionParts,
} from "./npmManifest.js";
import {
  candidateLockfiles,
  classifyDependencyFile,
  type DependencyFileKind,
  dirOf,
  isYarnRc,
  joinPath,
  lockfilesAbove,
  newPaths,
  PNPM_LOCKFILE,
  settingsKind,
  touchedPaths,
} from "./paths.js";
import { asShown, isCatalogSpec, samePackage, shownChanges, shownFor } from "./pnpmCatalogs.js";
import { parsePnpmLock } from "./pnpmLock.js";
import { parsePythonLock } from "./pythonLock.js";
import { indexIdentity, parsePyproject, parseRequirements, UNLOCKED_PYTHON_SECTIONS } from "./pythonManifest.js";
import { requirementGraph } from "./requirementIncludes.js";
import type { ResolvedDependencySettings } from "./settings.js";
import { catalogLookup, parseWorkspaceExtensions, parseYarnCatalogs } from "./settingsFiles.js";
import { inPlainRange, manifestIdentity, siblingDirectory, type WorkspaceLinks, workspaceLinks } from "./siblings.js";
import { isNestedAlias, isOffRegistry, isWorkspaceSpec, npmBareSelector, workspacePath } from "./specs.js";
import type {
  DependencyEcosystem,
  DependencySignal,
  DependencySignalId,
  LockArtifact,
  LockEntry,
  ManifestDependency,
  ParsedLockfile,
  ParsedManifest,
  SourceKind,
  SwappedDependency,
} from "./types.js";
import { isAllowedRegistryUrl, isPlainRegistryUrl, lockUrlPackage, publicPackageOf, REGISTRY_HOSTS } from "./urls.js";
import { parseYarnLock } from "./yarnLock.js";
import { appliesTo, renamedLockfiles } from "./yarnRc.js";

/** The most signals `dependencies.signals` holds; `truncated` counts the rest. */
export const MAX_DEPENDENCY_SIGNALS = 200;
/** The most files `dependencies.unread` names. */
export const MAX_DEPENDENCY_UNREAD = 100;

/** Why a manifest or lockfile was not checked: a read-plan drop, a side that could not be read, or a parse failure. */
export type DependencyUnreadReason = TestSourceDropReason | "unavailable" | "unparsable";

/** The report's `dependencies` object (schema/report.v2.json, since 0.8.0). */
export interface ReportDependencies {
  /** How many manifest dependencies and lockfile entries the pull request added or changed. */
  checked: number;
  /** `off`: no lookups were asked or could be made; `done`: every planned lookup answered; `unavailable`: some did not. */
  lookups: "off" | "done" | "unavailable";
  signals: DependencySignal[];
  truncated?: number;
  unread?: { path: string; reason: DependencyUnreadReason }[];
}

/** A dependency a package.json of the change now takes by `catalog:`, and what it declared at the merge base. */
interface CatalogMove {
  manifest: string;
  dep: ManifestDependency;
  old: ManifestDependency;
}

/** A yarn.lock header spec or pnpm key that asks for a URL: `name@https://…`. */
const URL_RANGE = /^@?[^@]*@https?:\/\//i;

const DAY_MS = 86_400_000;

export const SEVERITY: Readonly<Record<DependencySignalId, "block" | "warn">> = {
  D01: "block",
  D02: "warn",
  D03: "warn",
  D04: "block",
  D05: "block",
};

type Parsed = ParsedManifest | ParsedLockfile;

function parseFile(kind: DependencyFileKind, text: string, side: "base" | "head"): Parsed | null {
  switch (kind.format) {
    case "package-json":
      return parseNpmManifest(text);
    case "requirements":
      return parseRequirements(text, side === "base");
    case "pyproject":
      return parsePyproject(text);
    case "yarn-settings":
      return parseYarnCatalogs(text);
    case "pnpm-settings":
      return parseWorkspaceExtensions(text);
    case "package-lock":
      return parseNpmLock(text);
    case "pnpm":
      return parsePnpmLock(text);
    case "yarn":
      return parseYarnLock(text);
    case "poetry":
    case "uv":
      return parsePythonLock(text, kind.format);
  }
}

/** One side's files by path, or why the side could not be read. */
type SideIndex = { unavailable: true } | { files: Map<string, string>; dropped: Map<string, TestSourceDropReason> };

function indexSide(side: TestSourceSide): SideIndex {
  if ("unavailable" in side) return { unavailable: true };
  return {
    files: new Map(side.files.map((file) => [file.path, file.text])),
    dropped: new Map(side.dropped.map((drop) => [drop.path, drop.reason])),
  };
}

const KIND_WORDS: Readonly<Record<Exclude<SourceKind, "registry">, string>> = {
  git: "a git repository",
  url: "a URL outside the allowed registries",
  file: "a local file",
};

/** The D05 words of a file URL a lockfile records off the registry of a package whose source is on one (CORE-9 R4.8). */
const ARTIFACT_WORDS: Readonly<Record<LockArtifact["kind"], string>> = {
  sdist: "an sdist URL outside the allowed registries",
  wheel: "a wheel URL outside the allowed registries",
  archive: "a tool archive URL outside the allowed registries",
};

/** The D05 words of a nested alias where yarn classic may read it (`isNestedAlias`). */
const NESTED_WORDS = "declared as an alias of an alias, for which yarn classic installs another package";

/** The D05 words of a `jsr:` spec: JSR is a registry, but not one the run allows unless `npm.jsr.io` is an allowed host. */
const JSR_WORDS = "the JSR registry, outside the allowed registries";

/** The D05 words of a requirements file line that holds an environment variable pip or uv fills in. */
const VARIABLE_WORDS = "an environment variable, so the file does not say what is installed";

/** The D05 words of a requirement in a pyproject.toml that holds a field its build backend fills in. */
const FIELD_WORDS = "a field the build backend fills in, so the file does not say what is installed";

/** The kind of a file a requirements file includes, whatever it is called. */
const INCLUDED: DependencyFileKind = { ecosystem: "pypi", role: "manifest", format: "requirements" };

/**
 * The first touched path of each directory or file named like the start of a URL (`https:`): pip and uv try the URL of an
 * index as a path in the working directory before they ask the index, so `https:/pypi.org/simple/x/` is installed from.
 */
function urlNamedPaths(diff: readonly DiffFile[]): string[] {
  const found = new Map<string, string>();
  for (const { path, status } of diff) {
    const segments = status === "deleted" ? [] : path.split("/");
    const at = segments.findIndex((segment) => /https?:$/i.test(segment));
    const named = segments.slice(0, at + 1).join("/");
    if (at !== -1 && !found.has(named)) found.set(named, path);
  }
  return [...found.values()];
}

/** The settings files a change touches that declare a dependency, at HEAD or at the merge base, or may. */
function changedSettings(
  diff: readonly DiffFile[],
  sources: TestSources,
): Array<{ path: string; kind: DependencyFileKind; basePath: string | null }> {
  const textIn = (side: TestSourceSide, path: string) =>
    "unavailable" in side ? undefined : side.files.find((file) => file.path === path)?.text;
  return diff.flatMap((file) => {
    const kind = file.status === "deleted" ? null : settingsKind(file.path);
    if (kind === null) return [];
    const basePath =
      file.status === "added" || settingsKind(file.oldPath)?.format !== kind.format ? null : file.oldPath;
    const declares = (text: string | undefined, side: "base" | "head") => {
      const parsed = text === undefined ? null : (parseFile(kind, text, side) as ParsedManifest | null);
      return parsed === null || parsed.deps.length > 0;
    };
    // A `.yarnrc.yml` that was not read is named for the lockfile it may rename (`renamedLockfiles`).
    const head = textIn(sources.head, file.path);
    if (head === undefined && kind.format === "yarn-settings") return [];
    const declared = declares(head, "head") || (basePath !== null && declares(textIn(sources.base, basePath), "base"));
    return declared ? [{ path: file.path, kind, basePath }] : [];
  });
}

/** What `analyze` found: the offline findings (D04, D05), the added dependencies (for lookups) and what was not read. */
interface Analysis {
  checked: number;
  signals: DependencySignal[];
  unread: Map<string, DependencyUnreadReason>;
  /** Those of `unread` that were only read for what requirements files include. */
  unreadIncludes: Set<string>;
  /** Those of `unread` that are lockfiles by the name of a link, for a change behind the link. */
  unreadLinks: Set<string>;
  /**
   * The dependencies the pull request added, and those whose spec it changed, for the lookups (D01 to D03;
   * `newLookupNames` says which names of a changed one count), less those of a manifest D04 blocks because the untouched
   * lockfile beside it, which is not read, did not change (CORE-1248), and less those a lockfile links to a workspace
   * package of the repository (see `provenSibling`). `locks` say how the manifest's package manager reads an `npm:` spec
   * with no package name.
   */
  added: Array<AddedDependency & { path: string }>;
  /**
   * The names (`ecosystem:name`) a lockfile read at HEAD resolves outside the public registries, in any entry, new or
   * unchanged, and not also on one by an explicit URL: the lookups leave them out, so a private name never reaches a
   * public registry (CORE-1248).
   */
  offRegistry: Set<string>;
  /** The untouched manifests of linked workspace packages `provenSibling` needs and was not given. */
  siblingManifests: Set<string>;
}

/** The report fields of a package name and version: each present only when it passes the allow-list. */
function nameFields(
  ecosystem: DependencyEcosystem,
  name: string | null,
  version: string | null,
): { name?: string; version?: string } {
  return {
    ...(name !== null && isReportableName(ecosystem, name) ? { name } : {}),
    ...(version !== null && isReportableVersion(version.trim()) ? { version: version.trim() } : {}),
  };
}

function signal(
  id: DependencySignalId,
  ecosystem: DependencyEcosystem,
  path: string,
  line: number | null,
  detail: string,
  names: { name?: string; version?: string } = {},
): DependencySignal {
  // The schema's 300-character bound, as a last guard: every detail today is fixed words, numbers and at most one path the
  // caller has already shortened with `detailWithPath`, so nothing reaches this cut (CORE-1257).
  return {
    id,
    severity: SEVERITY[id],
    ecosystem,
    ...names,
    path,
    line,
    detail: cutCodePoints(detail, MAX_DETAIL_CHARS),
  };
}

function manifestNames(ecosystem: DependencyEcosystem, dep: ManifestDependency) {
  return nameFields(ecosystem, dep.named ? dep.name : null, dep.spec);
}

/**
 * The offline part of dependency safety over the manifests and lockfiles the diff touches and the files its requirements
 * files include, or null when there is none, no settings file it touches declares a dependency, no `.yarnrc.yml` points
 * yarn at another lockfile it touches (`renamedLockfiles`), it changes nothing behind a lockfile that is a link and it adds no path named like a URL (`urlNamedPaths`). Each touched file is read on the side(s) it
 * exists on and parsed; a file that could not be read or parsed is
 * named in `unread` and judged no further. `allowedHosts` are the private registry hosts the run allows besides the
 * four public ones: a URL on one (https, no user name, password or port) is no D05 signal. D05 judges only the lockfile
 * entries the change adds or moves, but every entry of a lockfile read at HEAD that resolves outside the public
 * registries (an allowed host included) puts its name in `offRegistry`, so the name is not looked up in a public
 * registry, also when the entry was already there and the change only declares it directly. The exception is a name the
 * same lockfile also installs from an explicit public registry URL, whatever that entry is called: that copy is judged,
 * and the install already asks the registry for the name. An entry that names no host is no such proof. The lockfiles
 * read at HEAD are the touched ones and those a touched manifest whose dependencies changed (a peer dependency or build
 * requirement included) is read against; one read only for these names, when D04 does not judge the change, is not
 * named in `unread` if it cannot be read, and its names are then looked up. An untouched lockfile beside a manifest is
 * not read, so while D04 blocks the manifest for it, `added` holds none of that manifest's names. `siblings` are the
 * manifests of an earlier result's `siblingManifests`, at the merge base.
 */
function analyze(
  diff: readonly DiffFile[],
  sources: TestSources,
  repoFiles: readonly string[],
  allowedHosts: readonly string[],
  siblings?: TestSourceSide,
): Analysis | null {
  const files = diff.filter(
    (file) => classifyDependencyFile(file.path) !== null || classifyDependencyFile(file.oldPath) !== null,
  );
  const renamed = renamedLockfiles(diff, sources.head, repoFiles);
  const graph = requirementGraph(diff, repoFiles, sources);
  const urlNamed = urlNamedPaths(diff);
  const settings = changedSettings(diff, sources);
  const linkedLocks = changedLinkedLockfiles(diff, sources.head);
  const found = [
    files,
    linkedLocks,
    settings,
    renamed.filter((rc) => rc.touched),
    graph.included,
    graph.outside,
    graph.unread,
    urlNamed,
  ];
  if (found.every((list) => list.length === 0)) return null;
  const tracked = new Set(repoFiles);
  const touched = touchedPaths(diff);
  const isNew = newPaths(diff);
  const sides = { base: indexSide(sources.base), head: indexSide(sources.head) };
  const cache = {
    base: new Map<string, Parsed | DependencyUnreadReason>(),
    head: new Map<string, Parsed | DependencyUnreadReason>(),
  };
  const analysis: Analysis = {
    checked: 0,
    signals: [],
    unread: new Map(),
    unreadIncludes: new Set(),
    unreadLinks: new Set(),
    added: [],
    offRegistry: new Set(),
    siblingManifests: new Set(),
  };
  for (const rc of renamed) if (rc.touched) analysis.unread.set(rc.path, rc.reason);
  for (const path of linkedLocks) {
    analysis.unread.set(path, "unsafe-path");
    analysis.unreadLinks.add(path);
  }
  const onAllowedHost = (url: string | undefined): boolean =>
    url !== undefined && allowedHosts.length > 0 && isAllowedRegistryUrl(url, allowedHosts);
  // A URL on a public host must be plain also where the allowed hosts name that host.
  const isOnRunsHost = (url: string | undefined, isPlain: boolean): boolean =>
    onAllowedHost(url) && (isPlain || !isAllowedRegistryUrl(url ?? ""));
  // Resolved outside the public registries: a git, file or URL source off the four public hosts (an allowed private
  // host included), or, in uv.lock, a file URL off the registry's hosts and the allowed hosts. The other ecosystem's
  // public host does not count: D05 reports it, but it shows no private name. `link` never counts: a new link entry
  // would otherwise skip the lookups with no D05 (`provenSibling` judges links).
  const resolvedOffRegistry = (entry: LockEntry): boolean => {
    const source = entry.source;
    if (source.kind === "git" || source.kind === "file") return true;
    if (source.kind === "url" && !source.allowed) return true;
    return entry.artifacts?.some((file) => !file.allowed && !onAllowedHost(file.url)) ?? false;
  };
  // Returns the names the lockfile installs from an explicit public registry URL.
  const excluded = new Map<ParsedLockfile, ReadonlySet<string>>();
  const excludeFromLookups = (eco: DependencyEcosystem, lock: ParsedLockfile): ReadonlySet<string> => {
    const known = excluded.get(lock);
    if (known !== undefined) return known;
    const off = new Set<string>();
    const proven = new Set<string>();
    excluded.set(lock, proven);
    for (const entry of lock.entries) {
      const name = entry.name === null || eco === "npm" ? entry.name : normalizePypiName(entry.name);
      if (resolvedOffRegistry(entry)) {
        if (name !== null) for (const each of [name, ...(entry.aliases ?? [])]) off.add(each);
      } else if (entry.source.kind === "url") {
        // The URL says what the install asks for, so an entry under another name, or none, is proof too.
        const asked = publicPackageOf(eco, entry.source.text, name);
        if (asked !== null) proven.add(asked);
      }
    }
    // Per lockfile: a public copy in one lockfile never releases a name another resolves privately.
    for (const name of off) if (!proven.has(name)) analysis.offRegistry.add(`${eco}:${name}`);
    return proven;
  };
  // `named`: whether a file that cannot be read is named in `unread`. A lockfile read only for the names the lookups
  // leave out is not: a change D04 does not judge must not fail on it, and its names are then looked up. Its reason
  // stays cached, so a later read that names files still names it.
  const read = (side: "base" | "head", path: string, kind: DependencyFileKind, named = true): Parsed | null => {
    // An included file is read as a requirements file also where its name is another reader's.
    const key = `${kind.format}:${path}`;
    let got = cache[side].get(key);
    if (got === undefined) {
      const index = sides[side];
      if ("unavailable" in index) got = "unavailable";
      else {
        const text = index.files.get(path);
        got =
          text === undefined ? (index.dropped.get(path) ?? "missing") : (parseFile(kind, text, side) ?? "unparsable");
      }
      cache[side].set(key, got);
    }
    if (typeof got === "string") {
      if (named && !analysis.unread.has(path)) analysis.unread.set(path, got);
      return null;
    }
    return got;
  };

  const byPath = new Map(files.map((file) => [file.path, file]));
  const supplied = siblings === undefined || "unavailable" in siblings ? [] : siblings.files;
  const siblingTexts = new Map(supplied.map((file) => [file.path, file.text]));
  const catalogs = new Map<string, ReturnType<typeof catalogsFor>>();
  const projects = new Map<string, ReturnType<typeof projectOf>>();
  let movesIntoCatalogs: Map<string, CatalogMove[]> | null = null;
  const linksOf = new Map<ParsedLockfile, WorkspaceLinks | null>();
  const identities = new Map<string, ReturnType<typeof siblingAt>>();
  // The pnpm lockfiles of the change, and what they show that a manifest of the change declares too (`shownInLockfiles`).
  const pnpmLocks: Array<{ path: string; base: ParsedLockfile | null; head: ParsedLockfile }> = [];
  const declaredToo = new Set<ManifestDependency>();

  const linked = new Set(diff.filter((file) => file.linkMode !== undefined).map((file) => file.path));
  if (!("unavailable" in sources.head)) {
    for (const file of sources.head.files) if (file.link === true) linked.add(file.path);
  }

  for (const file of files) {
    if (file.status === "deleted") continue;
    const kind = classifyDependencyFile(file.path);
    if (kind === null) continue;
    // A requirements file that is a link is the file it leads to, which the graph follows when it has the texts. Any other
    // that is a link is not read as its target.
    if (kind.format === "requirements" && linked.has(file.path) && !("unavailable" in sources.head)) continue;
    if (linked.has(file.path)) {
      analysis.unread.set(file.path, "unsafe-path");
      analysis.unreadLinks.add(file.path);
      continue;
    }
    const head = read("head", file.path, kind);
    if (head === null) continue;
    // Before the base is read, so a merge-base copy that cannot be read does not drop the HEAD exclusions.
    if (kind.role === "lock") excludeFromLookups(kind.ecosystem, head as ParsedLockfile);
    let base: Parsed | null = null;
    if (file.status === "modified" || file.status === "renamed") {
      const baseKind = classifyDependencyFile(file.oldPath);
      if (baseKind !== null && baseKind.format === kind.format) {
        base = read("base", file.oldPath, baseKind);
        if (base === null) continue;
      }
    } else if (kind.format === "pnpm") {
      // pnpm starts a branch's own lockfile from the main one, so what that holds is not new.
      const main = joinPath(dirOf(file.path), PNPM_LOCKFILE);
      if (main !== file.path) base = read("base", main, kind, false);
    }
    if (kind.role === "manifest") {
      manifest(file.path, kind, base as ParsedManifest | null, head as ParsedManifest);
    } else {
      lockfile(file, kind.ecosystem, base as ParsedLockfile | null, head as ParsedLockfile);
      if (kind.format === "pnpm") {
        pnpmLocks.push({ path: file.path, base: base as ParsedLockfile | null, head: head as ParsedLockfile });
      }
    }
  }
  for (const { path, kind, basePath } of settings) {
    const head = read("head", path, kind) as ParsedManifest | null;
    if (head === null) continue;
    const base = basePath === null ? null : (read("base", basePath, kind, false) as ParsedManifest | null);
    settingsFile(path, kind, base?.deps ?? [], head);
  }
  // Before the included files, which are Python's: npm names alone are compared with those already asked for.
  shownInLockfiles();
  const notReadAsIncluded = (path: string, reason: DependencyUnreadReason) => {
    if (analysis.unread.has(path)) return;
    analysis.unread.set(path, reason);
    analysis.unreadIncludes.add(path);
  };
  for (const { path, reason } of graph.unread) notReadAsIncluded(path, reason);
  for (const { path, basePath, constraint } of graph.included) {
    const head = read("head", path, INCLUDED) as ParsedManifest | null;
    if (head === null) continue;
    const base = basePath === null ? null : (read("base", basePath, INCLUDED) as ParsedManifest | null);
    if (basePath !== null && base === null) continue;
    // A file with a line that is no requirement is no list of requirements, such as one of keys: no name of it is sent,
    // and it is unread, so that nobody gains by such a line.
    if (head.refused) notReadAsIncluded(path, "unparsable");
    // A constraints file installs nothing by itself.
    manifest(path, INCLUDED, base, head, !constraint && !head.refused);
  }
  for (const { path, line } of graph.outside) {
    analysis.signals.push(signal("D05", "pypi", path, line, "includes a requirements file outside the repository"));
  }
  for (const path of urlNamed) {
    analysis.signals.push(
      signal(
        "D05",
        "pypi",
        path,
        null,
        "a committed path named like a URL, which pip and uv read instead of the index",
      ),
    );
  }
  return analysis;

  /** What a settings file declares, beside what it declared before (`before`). */
  function settingsFile(
    path: string,
    kind: DependencyFileKind,
    before: readonly ManifestDependency[],
    head: ParsedManifest,
  ): void {
    const deps = [...before];
    if (kind.format === "pnpm-settings") {
      // An extension that moves here from the package.json beside it was there.
      const beside = byPath.get(joinPath(dirOf(path), "package.json"));
      const besideKind = beside === undefined ? null : classifyDependencyFile(beside.oldPath);
      const was = beside === undefined || besideKind === null ? null : read("base", beside.oldPath, besideKind, false);
      deps.push(...((was as ParsedManifest | null)?.deps ?? []).filter((dep) => dep.section === PACKAGE_EXTENSIONS));
    } else deps.push(...movedIntoCatalog(path, head, before));
    manifest(path, kind, { ecosystem: "npm", deps, indexes: [] }, head);
    // As for a package.json: an unchanged lockfile it governs was not read, and may take the packages from elsewhere.
    const lockfiles =
      kind.format === "pnpm-settings"
        ? [joinPath(dirOf(path), PNPM_LOCKFILE)]
        : // yarn reads every `.yarnrc.yml` from where it runs up, so one in a workspace below the lockfile applies too.
          [...tracked].filter(
            (lock) =>
              classifyDependencyFile(lock)?.format === "yarn" && (appliesTo(path, lock) || appliesTo(lock, path)),
          );
    if (lockfiles.some((lock) => tracked.has(lock) && !touched.has(lock))) {
      analysis.added = analysis.added.filter((added) => added.path !== path);
    }
  }

  /**
   * The dependencies a package.json of the change declared at the merge base and now takes from a catalog entry of the
   * `.yarnrc.yml` at `path` that the file did not have before, each keyed as that entry: the entry was there, under the
   * spec the package.json gave it, so it is judged as a changed dependency, not an added one, and its own name is not
   * looked up again (`newLookupNames`). Where several package.json files moved the same entry, one that was not a range
   * of the registry wins, since its name may be private. Only an entry of the registries counts: the spec one package.json
   * had says nothing of the others that now take an entry off the registries, which is D05 as before, and has no own
   * name to look up.
   */
  function movedIntoCatalog(
    path: string,
    head: ParsedManifest,
    before: readonly ManifestDependency[],
  ): ManifestDependency[] {
    const had = new Set(before.map((dep) => dep.key));
    const entryOf = catalogLookup(head);
    const moves = catalogMoves();
    const moved = new Map<string, ManifestDependency>();
    // By the entries of this file, each looked up by name: the cost is the entries and their moves, not every move.
    for (const entry of head.deps) {
      if (entry.key === undefined || had.has(entry.key) || entry.kind !== "registry") continue;
      for (const { manifest: where, dep, old } of moves.get(entry.name) ?? []) {
        if (!appliesTo(path, where) || entryOf(dep)?.key !== entry.key) continue;
        const known = moved.get(entry.key);
        if (known !== undefined && (known.kind !== "registry" || isWorkspaceSpec(known.spec))) continue;
        moved.set(entry.key, { ...old, section: entry.section, key: entry.key, line: entry.line });
      }
    }
    return [...moved.values()];
  }

  /**
   * The `catalog:` dependencies of the package.json files of the change that had another spec at the merge base, by
   * name, read once for all the settings files.
   */
  function catalogMoves(): Map<string, CatalogMove[]> {
    if (movesIntoCatalogs !== null) return movesIntoCatalogs;
    movesIntoCatalogs = new Map();
    for (const file of files) {
      if (file.status !== "modified" && file.status !== "renamed") continue;
      const kind = classifyDependencyFile(file.path);
      const baseKind = classifyDependencyFile(file.oldPath);
      if (kind?.format !== "package-json" || baseKind?.format !== "package-json") continue;
      const now = read("head", file.path, kind, false) as ParsedManifest | null;
      const was = read("base", file.oldPath, baseKind, false) as ParsedManifest | null;
      if (now === null || was === null) continue;
      const before = new Map<string, ManifestDependency>();
      for (const old of was.deps) {
        if (!isCatalogSpec(old.spec)) before.set(`${old.section}\u0000${old.name}`, old);
      }
      for (const dep of now.deps) {
        const old = isCatalogSpec(dep.spec) ? before.get(`${dep.section}\u0000${dep.name}`) : undefined;
        if (old === undefined) continue;
        const known = movesIntoCatalogs.get(dep.name);
        const move = { manifest: file.path, dep, old };
        if (known === undefined) movesIntoCatalogs.set(dep.name, [move]);
        else known.push(move);
      }
    }
    return movesIntoCatalogs;
  }

  /**
   * Whether a lockfile records a dependency as declared (`recordsDependency`). yarn berry writes the range a `catalog:`
   * stands for, so it is looked for as the `.yarnrc.yml` files at and above the lockfile spell it.
   */
  function isRecorded(entry: { path: string; lock: ParsedLockfile }, path: string, dep: ManifestDependency) {
    const rel = relativeDir(entry.path, path) ?? "";
    if (entry.lock.format !== "yarn-berry" || !isCatalogSpec(dep.spec)) {
      return recordsDependency(entry.lock, rel, dep, projectOf(path));
    }
    const verdicts = catalogsFor(entry.path).map((find) => {
      if (find === null) return null;
      const listed = find(dep);
      return listed !== undefined && recordsDependency(entry.lock, rel, { ...dep, ...listed, name: dep.name });
    });
    return verdicts.includes(true) ? true : verdicts.includes(null) ? null : false;
  }

  /** The name and version a package.json gives its project at HEAD; null for another manifest, or one with no name. */
  function projectOf(path: string): { name: string; version: string | null } | null {
    if (projects.has(path)) return projects.get(path) ?? null;
    const index = sides.head;
    const text =
      "unavailable" in index || classifyDependencyFile(path)?.format !== "package-json"
        ? undefined
        : index.files.get(path);
    const found = text === undefined ? null : manifestIdentity("package-json", text);
    projects.set(path, found);
    return found;
  }

  /** The catalogs of each `.yarnrc.yml` at or above a lockfile; null for one that cannot be read. */
  function catalogsFor(lockPath: string): Array<ReturnType<typeof catalogLookup> | null> {
    let found = catalogs.get(lockPath);
    if (found === undefined) {
      found = [...tracked].flatMap((rc) => {
        const kind = isYarnRc(rc) && appliesTo(rc, lockPath) ? settingsKind(rc) : null;
        if (kind === null) return [];
        const parsed = read("head", rc, kind) as ParsedManifest | null;
        return [parsed === null ? null : catalogLookup(parsed)];
      });
      catalogs.set(lockPath, found);
    }
    return found;
  }

  /** `looksUp`: whether the names of the manifest are looked up. */
  function manifest(
    path: string,
    kind: DependencyFileKind,
    base: ParsedManifest | null,
    head: ParsedManifest,
    looksUp = true,
  ): void {
    const eco = kind.ecosystem;
    const changes = manifestChanges(base, head);
    analysis.checked += changes.added.length + changes.changed.length;
    const nested: ManifestDependency[] = [];
    for (const dep of [...changes.added, ...changes.changed]) {
      // A manifest may list a name more than once, one per marker: one the base had with the same source is no change.
      const was = changes.was.get(dep);
      if (was !== undefined && sameSource(was, dep)) continue;
      // A URL on a public host must be plain (`isPlainRegistryUrl`), also where the allowed hosts name that host, and on
      // a host of its own ecosystem, unless they do.
      const url = dep.url ?? "";
      const onRegistry = dep.allowedUrl === true && isPlainRegistryUrl(url, REGISTRY_HOSTS[eco]);
      const onRunsHost = isOnRunsHost(dep.url, dep.allowedUrl === true);
      if (dep.variable !== undefined) {
        analysis.signals.push(
          signal(
            "D05",
            eco,
            path,
            dep.line,
            `declared with ${kind.format === "pyproject" ? FIELD_WORDS : VARIABLE_WORDS}`,
            manifestNames(eco, dep),
          ),
        );
      } else if (dep.kind !== "registry" && isOffRegistry(dep.kind, onRegistry || onRunsHost)) {
        const from = dep.registry === "jsr" ? JSR_WORDS : KIND_WORDS[dep.kind];
        const field = isTreeSection(dep.section) ? ` in ${dep.section}` : "";
        analysis.signals.push(
          signal("D05", eco, path, dep.line, `declared from ${from}${field}`, manifestNames(eco, dep)),
        );
      } else if (eco === "npm" && isNestedAlias(dep.spec)) nested.push(dep);
    }
    const baseIndexes = new Set((base?.indexes ?? []).map(indexIdentity));
    for (const option of head.indexes) {
      const onHost = option.allowed || onAllowedHost(option.url);
      // An `-r` that became a `-c` brings in less than before.
      const wider = option.include === "constraints" ? indexIdentity({ ...option, include: "requirements" }) : "";
      if (onHost && option.variable !== true) continue;
      if (baseIndexes.has(indexIdentity(option)) || baseIndexes.has(wider)) continue;
      const what = option.include === undefined ? "adds a package index" : "includes a requirements file";
      const where = option.table === undefined ? "" : ` in ${option.table}`;
      const detail = onHost ? `${what} with ${VARIABLE_WORDS}` : `${what} outside the allowed registries${where}`;
      analysis.signals.push(signal("D05", eco, path, option.line, detail));
    }
    if (!looksUp) return;
    // Filled below, once the lockfiles that govern the manifest are read.
    const locks: GoverningLock[] =
      kind.format === "yarn-settings" ? ["yarn-berry"] : kind.format === "pnpm-settings" ? ["pnpm"] : [];
    const onRegistry: Array<ReadonlySet<string>> = [];
    for (const dep of changes.added) analysis.added.push({ ecosystem: eco, dep, path, locks });
    for (const [dep, was] of changes.was) {
      analysis.added.push({ ecosystem: eco, dep, path, locks, changed: { was, onRegistry } });
    }
    if (kind.format === "pyproject") {
      // Also with another version in the same change. A git or URL spec that became a version is in `changes.was` above.
      const known = new Set(head.deps);
      for (const dep of changes.added) known.delete(dep);
      for (const [dep, was] of changes.was) if (was.kind !== "registry") known.delete(dep);
      for (const dep of movedToPublic(path, [...known])) analysis.added.push({ ecosystem: eco, dep, path, locks });
    }

    if (kind.format !== "package-json" && kind.format !== "pyproject") return;
    if (changes.added.length + changes.changed.length + changes.removed.length === 0) return;
    // Peer dependencies are never installed; build requirements are installed at build time, but no lockfile records
    // them; a pnpm lockfile records package extensions by a checksum only, the same wherever pnpm's settings hold them. So
    // none of these is lockfile drift: D04 judges the change only when another dependency changed (`judged`). The
    // lockfiles are still read for the names the lookups leave out (CORE-1248), so a peer dependency the workspace root
    // lockfile resolves from a private host is not looked up; such a read names no unreadable lockfile in `unread`.
    const installed = (deps: ManifestDependency[]) =>
      deps.filter(
        ({ section }) =>
          section !== "peerDependencies" && section !== PACKAGE_EXTENSIONS && !UNLOCKED_PYTHON_SECTIONS.has(section),
      );
    const declared = installed([...changes.added, ...changes.changed]);
    const judged = declared.length > 0 || installed(changes.removed).length > 0;
    // The lockfile to compare with is the one the settings name, which is not read.
    if (judged && eco === "npm") {
      for (const rc of renamed) if (appliesTo(rc.path, path)) analysis.unread.set(rc.path, rc.reason);
    }
    let governing: Array<{ path: string; lock: ParsedLockfile | null }> = [];
    const above: Array<{ path: string; lock: ParsedLockfile }> = [];
    const candidates = candidateLockfiles(path, eco, kind.format, tracked, isNew);
    // The directory of the lockfiles that were there: nearer ones are new with the change.
    const standing = dirOf(candidates.at(-1) ?? "");
    const isStanding = (lock: { path: string }) => dirOf(lock.path) === standing;
    for (const lockPath of candidates) {
      const lockKind = classifyDependencyFile(lockPath);
      if (lockKind === null) continue;
      const needed = touched.has(lockPath) || relativeDir(lockPath, path) !== "";
      const lock = needed ? (read("head", lockPath, lockKind, judged) as ParsedLockfile | null) : null;
      const proven = lock === null ? null : excludeFromLookups(lockKind.ecosystem, lock);
      if (lock !== null) above.push({ path: lockPath, lock });
      if (mayGovern(lockPath, lock, path)) {
        if (proven !== null) onRegistry.push(proven);
        if (eco === "npm") locks.push(...lockReadings(lockPath, lockKind, lock));
      }
      if (judged && governs(lockPath, lock, path) === true) governing.push({ path: lockPath, lock });
    }
    // A lockfile put beside the manifest of a project that another one lists takes nothing from that one.
    if (governing.some(isStanding)) governing = governing.filter(isStanding);
    if (eco === "npm") {
      addCatalogTargets(path);
      // As where D04 blocks (below): an unchanged lockfile beside the manifest was not read, and may resolve the packages
      // an extension adds from a private registry.
      const beside = candidateLockfiles(path, eco, kind.format, tracked).filter(
        (lock) => relativeDir(lock, path) === "",
      );
      if (beside.length > 0 && !beside.some((lock) => touched.has(lock))) {
        analysis.added = analysis.added.filter((a) => a.path !== path || a.dep.section !== PACKAGE_EXTENSIONS);
      }
    }
    leaveOutSiblings(path, kind.format, eco);
    for (const dep of mayBeYarnClassic(locks) ? nested : []) {
      const field = isOverrideSection(dep.section) ? ` in ${dep.section}` : "";
      analysis.signals.push(signal("D05", eco, path, dep.line, `${NESTED_WORDS}${field}`, manifestNames(eco, dep)));
    }
    if (eco === "npm") {
      // pnpm may install the project from the workspace above a new lockfile, which then says nothing of its links.
      const isPnpmAbove = above.some((entry) => isStanding(entry) && entry.lock.format === "pnpm");
      const judging = <T extends { path: string }>(locks: T[]) => (isPnpmAbove ? locks.filter(isStanding) : locks);
      workspacePaths(path, declared, judging(governing), judging(above));
    }
    if (governing.length === 0) return;
    const updated = governing.filter((entry) => touched.has(entry.path));
    if (updated.length === 0) {
      const first = governing[0] as { path: string };
      const line = declared.length === 0 ? null : Math.min(...declared.map((dep) => dep.line));
      analysis.signals.push(
        signal(
          "D04",
          eco,
          path,
          line,
          detailWithPath("dependencies changed but the lockfile ", first.path, " did not"),
        ),
      );
      // The untouched lockfile beside the manifest was not read (node-io reads an untouched one only in an ancestor
      // directory), so the private names it resolves are not known: none of the names this manifest adds, peer
      // dependencies and build requirements included, is looked up (CORE-1248). The D04 above blocks the change; once
      // the lockfile is updated it is read, and the lookups run.
      if (governing.some((entry) => entry.lock === null)) {
        analysis.added = analysis.added.filter((added) => added.path !== path);
      }
      return;
    }
    // An override is judged by "the lockfile did not change" only: no lockfile records it as an importer specifier.
    for (const dep of declared.filter((d) => !isTreeSection(d.section))) {
      const verdicts = updated.map((entry) =>
        entry.lock === null ? null : isRecorded({ path: entry.path, lock: entry.lock }, path, dep),
      );
      if (verdicts.length > 0 && verdicts.every((verdict) => verdict === false)) {
        const lockName = (updated[0] as { path: string }).path;
        analysis.signals.push(
          signal(
            "D04",
            eco,
            path,
            dep.line,
            detailWithPath("the lockfile ", lockName, " does not record this dependency as declared"),
            manifestNames(eco, dep),
          ),
        );
      }
    }
  }

  /**
   * D05 for each `workspace:` path a manifest declares that leads to no project a lockfile lists: pnpm links the directory
   * whether or not it is one. A changed pnpm-lock.yaml that governs the manifest is judged itself, and where no governing
   * lockfile changed, D04 blocks. Yarn berry refuses a directory that is no project, so its lockfile counts as a list too,
   * but not beside a pnpm-lock.yaml: that one says what is installed.
   */
  function workspacePaths(
    path: string,
    declared: readonly ManifestDependency[],
    governing: ReadonlyArray<{ path: string; lock: ParsedLockfile | null }>,
    above: ReadonlyArray<{ path: string; lock: ParsedLockfile }>,
  ): void {
    const changed = governing.filter((entry) => touched.has(entry.path));
    if (governing.length > 0 && changed.length === 0) return;
    if (changed.some(({ lock }) => lock === null || lock.format === "pnpm")) return;
    const pnpm = governing.some((entry) => classifyDependencyFile(entry.path)?.format === "pnpm");
    const lists = above.filter(({ lock }) => lock.format === "pnpm" || (lock.format === "yarn-berry" && !pnpm));
    for (const dep of declared) {
      const target = workspacePath(dep.spec);
      if (target === null) continue;
      const directory = siblingDirectory(dirOf(path), target);
      if (directory !== null && lists.some((entry) => links(entry.path, entry.lock)?.members.has(directory))) continue;
      const field = isTreeSection(dep.section) ? ` in ${dep.section}` : "";
      analysis.signals.push(
        signal("D05", "npm", path, dep.line, `declared from ${KIND_WORDS.file}${field}`, manifestNames("npm", dep)),
      );
    }
  }

  /**
   * The dependencies of a pyproject.toml, of those it already declared, that its lockfile newly takes from PyPI: no
   * entry of the name was on a public registry at the merge base, one was off them (a private index, git, a path, the
   * workspace), and one has the source `https://pypi.org/simple` at HEAD. Dropping or editing a `[tool.uv.sources]`
   * entry or an index does this with no change, or only another version, in the dependency. The explicit URL shows the
   * install asks PyPI for the name, so it can be looked up; a lockfile that gives none (poetry's for PyPI) or that is new
   * shows nothing (docs/LIMITS.md). One that moved with its pyproject.toml to another directory is not new.
   */
  function movedToPublic(path: string, declared: ManifestDependency[]): ManifestDependency[] {
    const moved = new Set<string>();
    for (const lockPath of candidateLockfiles(path, "pypi", "pyproject", tracked)) {
      const lockKind = classifyDependencyFile(lockPath);
      const change = byPath.get(lockPath);
      if (lockKind === null || change === undefined) continue;
      const name = lockPath.slice(lockPath.lastIndexOf("/") + 1);
      const from =
        change.status === "added" ? joinPath(dirOf(byPath.get(path)?.oldPath ?? path), name) : change.oldPath;
      const wasThere = diff.some((file) => file.status !== "added" && file.oldPath === from);
      if (!wasThere || classifyDependencyFile(from)?.format !== lockKind.format) continue;
      const now = read("head", lockPath, lockKind) as ParsedLockfile | null;
      const was = read("base", from, lockKind, change.status !== "added") as ParsedLockfile | null;
      if (now === null || was === null) continue;
      const before = pypiSources(was);
      for (const [name, at] of pypiSources(now)) {
        if (at.public && before.get(name)?.off === true && !before.get(name)?.public) moved.add(name);
      }
    }
    // Each name once, at its first declaration: it may also be in an extra, a group or `[tool.uv.sources]`.
    return declared.filter(
      (dep) =>
        dep.named &&
        dep.kind === "registry" &&
        !UNLOCKED_PYTHON_SECTIONS.has(dep.section) &&
        moved.delete(normalizePypiName(dep.name)),
    );
  }

  /** Where a Python lockfile takes each name from: an explicit PyPI index URL, and anywhere else that it names. */
  function pypiSources(lock: ParsedLockfile): Map<string, { public: boolean; off: boolean }> {
    const sources = new Map<string, { public: boolean; off: boolean }>();
    for (const entry of lock.entries) {
      if (entry.name === null || entry.source.kind === "registry") continue;
      const name = normalizePypiName(entry.name);
      const at = sources.get(name) ?? { public: false, off: false };
      if (entry.source.kind === "url" && publicPackageOf("pypi", entry.source.text, name) !== null) at.public = true;
      else at.off = true;
      sources.set(name, at);
    }
    return sources;
  }

  /**
   * Adds, for each `catalog:` dependency a manifest added or changed, the other packages the pnpm lockfiles at and above it
   * show for it. The dependency as declared stays as it is: the pull request writes the lockfile, and the settings that say
   * which one pnpm reads are not read, so no lockfile shows that its own name is not installed.
   */
  function addCatalogTargets(path: string): void {
    const targets: Analysis["added"] = [];
    for (const lockPath of lockfilesAbove(path, "npm", tracked)) {
      const kind = classifyDependencyFile(lockPath);
      if (kind?.format !== "pnpm") continue;
      const head = read("head", lockPath, kind, false) as ParsedLockfile | null;
      const change = byPath.get(lockPath);
      const base =
        change === undefined ? head : change.status === "modified" ? read("base", lockPath, kind, false) : null;
      const dir = relativeDir(lockPath, path) ?? "";
      for (const added of analysis.added) {
        if (added.path !== path) continue;
        const { dep, changed } = added;
        const isCatalog = isCatalogSpec(dep.spec);
        for (const shown of shownFor(dep, head, dir)) {
          if (!isCatalog && shown.spec !== dep.spec) continue;
          declaredToo.add(shown);
          if (!isCatalog) continue;
          const before =
            changed && isCatalogSpec(changed.was.spec) ? shownFor(changed.was, base as ParsedLockfile | null, dir) : [];
          const was = changed && { ...changed, was: samePackage(before, shown) ?? changed.was };
          const target = { ...added, dep: asShown(dep, shown), shown: true as const };
          targets.push({ ...target, ...(was === undefined ? {} : { changed: was }) });
        }
      }
    }
    analysis.added = analysis.added.concat(targets);
  }

  /**
   * Adds to the lookups what a pnpm lockfile shows to have changed and no manifest of the change does: the package a
   * `catalog:` dependency installs when only its catalog entry changed, and an override pnpm-workspace.yaml holds. One
   * finding for each package, however many importers use the entry. Its sources are the lockfile's own entries, which D05
   * judges, but for a URL on a public registry that is not spelled plainly: it is D05 here as in a package.json.
   */
  function shownInLockfiles(): void {
    if (pnpmLocks.length === 0) return;
    // The names that are asked for: one that is kept in the job for another dependency hides nothing (`planLookups`).
    const keys = (added: AddedDependency) => [...dependenciesByLookup([added], analysis.offRegistry).keys()];
    const asked = new Set(analysis.added.flatMap(keys));
    for (const { path, base, head } of pnpmLocks) {
      const onRegistry = [excludeFromLookups("npm", head)];
      for (const { dep, was } of shownChanges(base, head)) {
        if (dep.kind === "url" && dep.allowedUrl !== true && isAllowedRegistryUrl(dep.url ?? "")) {
          const detail = `declared from ${KIND_WORDS.url}${isTreeSection(dep.section) ? ` in ${dep.section}` : ""}`;
          analysis.signals.push(signal("D05", "npm", path, dep.line, detail, manifestNames("npm", dep)));
        }
        if (declaredToo.has(dep)) continue;
        const added: Analysis["added"][number] = {
          ecosystem: "npm",
          dep,
          path,
          locks: ["pnpm"],
          shown: true,
          ...(was === null ? {} : { changed: { was, onRegistry } }),
        };
        const names = keys(added).filter((name) => !asked.has(name));
        if (names.length === 0) continue;
        for (const name of names) asked.add(name);
        analysis.added.push(added);
      }
    }
  }

  /** Whether a lockfile governs a manifest or records too little to tell (yarn classic, package-lock.json v1, unread). */
  function mayGovern(lockPath: string, lock: ParsedLockfile | null, path: string): boolean {
    return governs(lockPath, lock, path) !== false || (lock?.importers === null && lock.format !== "yarn-berry");
  }

  /**
   * How the package manager of a lockfile reads an `npm:` spec (see `GoverningLock`). The pull request writes the
   * lockfile, and one yarn.lock can be valid for both yarn versions, so a yarn berry one that was not one at the merge
   * base (added, or yarn classic before) is read as no lockfile as well. One that turns into yarn classic is not: the other
   * reading would send the key of an alias, which may be private.
   */
  function lockReadings(lockPath: string, kind: DependencyFileKind, lock: ParsedLockfile | null): GoverningLock[] {
    const format = lock?.format ?? (kind.format === "package-lock" ? kind.format : null);
    const change = byPath.get(lockPath);
    if (format !== "yarn-berry" || change === undefined) return [format];
    const base =
      change.status === "modified" ? (read("base", lockPath, kind, false) as ParsedLockfile | null)?.format : undefined;
    return base === format ? [format] : [format, null];
  }

  /**
   * Drops from `added` the dependencies of one manifest that are packages of its own workspace: an unscoped package a
   * member declares with a version range is linked, not fetched, and its name is often private. The pull request writes
   * the lockfile, so a link alone proves nothing; `provenSibling` asks the merge base too. Nothing is dropped when a
   * lockfile at or above the manifest was not read at HEAD, has no readable copy at the merge base (the change added or
   * renamed it) or is spelled so that it proves no link (`workspaceLinks`). Everything not proven stays, and is looked up.
   */
  function leaveOutSiblings(path: string, format: "package-json" | "pyproject", eco: DependencyEcosystem): void {
    const locks: Array<{ head: WorkspaceLinks; base: WorkspaceLinks }> = [];
    for (const lockPath of lockfilesAbove(path, eco, tracked)) {
      const lockKind = classifyDependencyFile(lockPath);
      if (lockKind === null) return;
      const head = read("head", lockPath, lockKind, false) as ParsedLockfile | null;
      // A lockfile that was not read may install a copy from a registry.
      if (head === null) return;
      const change = byPath.get(lockPath);
      let base: ParsedLockfile | null = head;
      if (change !== undefined) {
        if (change.status !== "modified") return;
        base = read("base", lockPath, lockKind, false) as ParsedLockfile | null;
      }
      if (base === null) return;
      const at = { head: links(lockPath, head), base: links(lockPath, base) };
      if (at.head === null || at.base === null) return;
      locks.push({ head: at.head, base: at.base });
    }
    if (locks.length === 0) return;
    analysis.added = analysis.added.filter(
      (added) => added.path !== path || !provenSibling(path, format, added, locks),
    );
  }

  function links(lockPath: string, lock: ParsedLockfile): WorkspaceLinks | null {
    let found = linksOf.get(lock);
    if (found === undefined) {
      found = workspaceLinks(lockPath, lock);
      linksOf.set(lock, found);
    }
    return found;
  }

  /**
   * Whether an added dependency is certainly a package of the same workspace, so no install from the lockfile asks a
   * registry for it: no lockfile at or above the manifest, each read at the merge base and at HEAD, holds another copy of
   * the name at HEAD; one links it to a directory; that lockfile listed both the manifest's directory and the link's at
   * the merge base; the directory's manifest has that name at the merge base and at HEAD; and, for npm, its version is a
   * full one in the declared range, or the package manager would fetch the name instead. A package the pull request adds,
   * or renames to the name, is never proven: a planted directory would otherwise skip D01 for any package.
   */
  function provenSibling(
    path: string,
    format: "package-json" | "pyproject",
    added: Analysis["added"][number],
    locks: ReadonlyArray<{ head: WorkspaceLinks; base: WorkspaceLinks }>,
  ): boolean {
    const { ecosystem, dep } = added;
    const asked = newLookupNames(added);
    // An alias and a URL ask a registry by name, and no lockfile records a build requirement.
    if (asked.length !== 1 || asked[0]?.from !== "own" || UNLOCKED_PYTHON_SECTIONS.has(dep.section)) return false;
    const name = asked[0].name;
    const targets = new Set<string>();
    for (const { head, base } of locks) {
      if (head.copies.has(name)) return false;
      for (const target of head.links.get(name) ?? []) {
        if (!base.members.has(dirOf(path)) || !base.members.has(target)) return false;
        targets.add(target);
      }
    }
    if (targets.size !== 1) return false;
    const manifestPath = joinPath(
      [...targets][0] as string,
      format === "package-json" ? "package.json" : "pyproject.toml",
    );
    let sibling = identities.get(manifestPath);
    if (sibling === undefined) {
      sibling = siblingAt(manifestPath, format);
      identities.set(manifestPath, sibling);
    }
    if (sibling === null || sibling.base !== name || sibling.head !== name) return false;
    return (
      ecosystem === "pypi" ||
      (sibling.version !== null && inPlainRange(sibling.version, npmBareSelector(dep.spec) ?? dep.spec))
    );
  }

  /** The name of a manifest's package at the merge base and at HEAD, and its version at HEAD; null when not both known. */
  function siblingAt(
    path: string,
    format: "package-json" | "pyproject",
  ): { base: string; head: string; version: string | null } | null {
    if (!tracked.has(path)) return null;
    const change = byPath.get(path);
    if (change === undefined) {
      const text = siblingTexts.get(path);
      if (text === undefined) {
        analysis.siblingManifests.add(path);
        return null;
      }
      const same = manifestIdentity(format, text);
      return same === null ? null : { base: same.name, head: same.name, version: same.version };
    }
    if (change.status !== "modified" || "unavailable" in sides.base || "unavailable" in sides.head) return null;
    const before = manifestIdentity(format, sides.base.files.get(path) ?? "");
    const after = manifestIdentity(format, sides.head.files.get(path) ?? "");
    return before === null || after === null ? null : { base: before.name, head: after.name, version: after.version };
  }

  /**
   * The dependencies of entries the `resolutions` of the package.json beside a berry yarn.lock replace, on one side. yarn
   * never installs one as the entry names it when a selector replaces it for every package (`name`), for that package's
   * (`parent/name`) or for one resolution of it (`parent@npm:1.0.0/name`). Berry then writes no header for the replaced
   * spec; classic does, so there nothing is missing. A package.json that cannot be read replaces nothing at HEAD and, at
   * the merge base, everything: what the entry names is then judged.
   */
  function replacedAt(side: "base" | "head", lockPath: string, lock: ParsedLockfile | null): IsReplaced {
    const path = joinPath(dirOf(lockPath), "package.json");
    const kind = classifyDependencyFile(path);
    const changed = files.some((file) => file.status !== "added" && file.oldPath === path);
    const there = side === "head" ? tracked.has(path) : changed || (tracked.has(path) && !byPath.has(path));
    if (lock?.format !== "yarn-berry" || kind === null || !there) return () => () => false;
    const beside = read(changed ? side : "head", path, kind, false) as ParsedManifest | null;
    if (beside === null) return () => () => side === "base";
    const byParent = new Map<string, Set<string>>();
    for (const resolution of beside.deps) {
      if (resolution.section !== "resolutions") continue;
      const { parent, name } = resolutionParts(resolution.key ?? resolution.name);
      byParent.set(parent, (byParent.get(parent) ?? new Set()).add(name));
    }
    return (entry) => {
      const replaced = ["", entry.name, entry.resolution].flatMap((parent) => byParent.get(parent ?? "") ?? []);
      return (dep) => replaced.some((names) => names.has(dep.name));
    };
  }

  function lockfile(file: DiffFile, eco: DependencyEcosystem, base: ParsedLockfile | null, head: ParsedLockfile): void {
    const { path } = file;
    const changes = lockChanges(base, head);
    analysis.checked += changes.added.length + changes.changed.length;
    for (const entry of changes.sourceNew) {
      const source = entry.source;
      const onHost =
        source.kind === "url" &&
        ((source.allowed && isAllowedRegistryUrl(source.text, REGISTRY_HOSTS[eco])) || onAllowedHost(source.text));
      const off =
        !onHost && (source.kind === "url" || source.kind === "git" || source.kind === "file")
          ? (source.kind as "url" | "git" | "file")
          : null;
      // A source on a registry still downloads from the file URLs a uv.lock records: the first one off the registry's
      // hosts and the allowed hosts is the package's one finding. An off-registry source is that finding already.
      const artifact =
        off === null ? entry.artifacts?.find((file) => !file.allowed && !onAllowedHost(file.url)) : undefined;
      if (off === null && artifact === undefined) continue;
      analysis.signals.push(
        artifact === undefined
          ? signal("D05", eco, path, entry.line, `resolved from ${KIND_WORDS[off ?? "url"]}`, entryNames(eco, entry))
          : signal(
              "D05",
              eco,
              path,
              artifact.line,
              `resolved from ${ARTIFACT_WORDS[artifact.kind]}`,
              entryNames(eco, entry),
            ),
      );
    }
    for (const entry of changes.sourceNew) {
      // A public registry's URL says which package the package manager downloads, whatever the entry calls it. One
      // spelled so that it cannot be told (D05 already reports a URL that is not allowed) is judged as another package.
      const { source } = entry;
      if (eco !== "npm" || source.kind !== "url") continue;
      const asked = lockUrlPackage(source.text);
      if (asked === null || asked === entry.name || (asked === undefined && !source.allowed)) continue;
      // A yarn.lock entry that only URLs ask for installs what the manifest names, which the manifest is judged for.
      // So does a pnpm entry whose key is the URL an importer asks for.
      if (entry.ranges?.every((range) => URL_RANGE.test(range)) === true || URL_RANGE.test(entry.key)) continue;
      const detail =
        asked === undefined
          ? "the lockfile downloads it from a registry URL that is not spelled plainly"
          : "the lockfile installs another package than the one the project asks for";
      analysis.signals.push(signal("D04", eco, path, entry.line, detail, nameFields(eco, entry.name, null)));
    }
    if (head.entries.some((entry) => entry.unlisted !== undefined)) {
      const before = { lock: base, isReplaced: replacedAt("base", file.oldPath, base) };
      for (const dep of newUnlisted(before, { lock: head, isReplaced: replacedAt("head", path, head) })) {
        if (isOnRunsHost(dep.url, isPlainRegistryUrl(dep.url ?? ""))) continue;
        const detail = `an entry depends on it from ${KIND_WORDS[dep.kind]} and the lockfile has no entry for it`;
        analysis.signals.push(signal("D05", eco, path, dep.line, detail, nameFields(eco, dep.name, null)));
      }
    }
    for (const entry of changes.integrityChanged) {
      analysis.signals.push(
        signal(
          "D04",
          eco,
          path,
          entry.line,
          "the same version has a different integrity hash than at the merge base",
          entryNames(eco, entry),
        ),
      );
    }
    const swappedBefore = new Set((base?.swapped ?? []).map(swapKey));
    for (const swap of head.swapped ?? []) {
      if (swappedBefore.has(swapKey(swap))) continue;
      const detail = "the lockfile installs another package than the one the project asks for";
      analysis.signals.push(signal("D04", eco, path, swap.line, detail, nameFields(eco, swap.name, null)));
    }
    const notChecked: Array<[LockEntry[], string]> = [
      [changes.integrityLost, "the same version had an integrity hash at the merge base and has none now"],
      [changes.integrityWeaker, "the same version has an integrity hash of a weaker algorithm than at the merge base"],
    ];
    for (const [entries, detail] of notChecked) {
      for (const entry of entries) {
        analysis.signals.push(signal("D04", eco, path, entry.line, detail, entryNames(eco, entry)));
      }
    }
  }
}

const swapKey = ({ dir, name, installed }: SwappedDependency) => JSON.stringify([dir, name, installed]);

function entryNames(ecosystem: DependencyEcosystem, entry: LockEntry) {
  return nameFields(ecosystem, entry.name, entry.version);
}

/**
 * The packages the Action looks up for a change (see `planLookups`), or null when the diff touches no manifest or
 * lockfile. `siblingManifests`, present only when there is one, are untouched manifests of packages a lockfile links: the
 * caller reads them at the merge base and plans again with them as `siblings`; a package whose manifest it does not give
 * stays planned. Pure: the Action makes the requests and passes the results to `check()` as `dependencyLookups`.
 */
export function planDependencyLookups(
  diff: readonly DiffFile[],
  sources: TestSources,
  repoFiles: readonly string[],
  settings: ResolvedDependencySettings,
  siblings?: TestSourceSide,
): { planned: PlannedLookup[]; overCap: number; siblingManifests?: string[] } | null {
  if (settings.mode !== "lookup") return { planned: [], overCap: 0 };
  const analysis = analyze(diff, sources, repoFiles, settings.allowedHosts ?? [], siblings);
  if (analysis === null) return null;
  const siblingManifests = [...analysis.siblingManifests].sort(byCodeUnit);
  return {
    ...planLookups(analysis.added, analysis.offRegistry, settings.registries),
    ...(siblingManifests.length === 0 ? {} : { siblingManifests }),
  };
}

function sortSignals(signals: DependencySignal[]): DependencySignal[] {
  return signals.sort(
    (a, b) =>
      byCodeUnit(a.id, b.id) ||
      byCodeUnit(a.path, b.path) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      byCodeUnit(a.name ?? "", b.name ?? "") ||
      byCodeUnit(a.detail, b.detail),
  );
}

/**
 * Dependency safety (A13) for one change: D04 and D05 from the touched manifests and lockfiles at the merge base and at
 * HEAD, and, with lookups in the settings and their results, D01 to D03 for the added packages. Undefined when the diff
 * touches no manifest or lockfile. Signals sort by id, path, line and name; at most 200 are kept.
 */
export function checkDependencies(input: {
  diff: readonly DiffFile[];
  sources: TestSources;
  repoFiles: readonly string[];
  settings: ResolvedDependencySettings;
  lookups?: DependencyLookups;
}): { report: ReportDependencies; messages: Message[] } | undefined {
  const { settings } = input;
  const analysis = analyze(
    input.diff,
    input.sources,
    input.repoFiles,
    settings.allowedHosts ?? [],
    input.lookups?.siblings,
  );
  if (analysis === null) return undefined;
  const signals = [...analysis.signals];
  let lookups: ReportDependencies["lookups"] = "off";
  let unavailable: Message | null = null;
  if (settings.mode === "lookup" && input.lookups !== undefined) {
    const { planned, overCap } = planLookups(analysis.added, analysis.offRegistry, settings.registries);
    const results = new Map(input.lookups.results.map((result) => [`${result.ecosystem}:${result.name}`, result]));
    const byLookup = dependenciesByLookup(analysis.added, analysis.offRegistry);
    const headTime = input.lookups.headTime;
    let unanswered = 0;
    const emitted = new Set<string>();
    for (const planned1 of planned) {
      const result = results.get(`${planned1.ecosystem}:${planned1.name}`);
      if (result === undefined || result.outcome === "unavailable") {
        unanswered++;
        continue;
      }
      const at = byLookup.get(`${planned1.ecosystem}:${planned1.name}`) ?? [];
      const emit = (id: DependencySignalId, detail: string) => {
        for (const { added, name } of at) {
          // `npm:1.0.0` where nothing says that a package called `1.0.0` was meant: that none exists is no finding.
          if (id === "D01" && name.tentative) continue;
          const { ecosystem, dep, path } = added;
          // An alias or a URL installs another package than its key says: the finding names the one that was looked up.
          const names = {
            ...manifestNames(ecosystem, dep),
            ...(name.from === "own" ? {} : nameFields(ecosystem, name.name, null)),
          };
          // Once, when several lockfiles show the same package for a `catalog:` dependency.
          const key = JSON.stringify([id, path, dep.line, dep.section, dep.key ?? dep.name, names.name, detail]);
          if (emitted.has(key)) continue;
          emitted.add(key);
          signals.push(signal(id, ecosystem, path, dep.line, detail, names));
        }
      };
      if (result.outcome === "not-found") {
        emit("D01", "not found in the registry");
        continue;
      }
      const published = result.firstPublished;
      if (typeof published === "number" && headTime !== null) {
        const days = Math.max(0, Math.floor((headTime - published) / DAY_MS));
        if (days < settings.minAgeDays) {
          emit("D02", `first published ${days} days before the head commit (minimum ${settings.minAgeDays})`);
        }
      }
      if (planned1.ecosystem === "npm") {
        const downloads = result.weeklyDownloads;
        if (downloads === "unavailable") unanswered++;
        else if (typeof downloads === "number" && downloads < settings.minWeeklyDownloads) {
          emit("D03", `${downloads} downloads last week (minimum ${settings.minWeeklyDownloads})`);
        }
      }
    }
    lookups = unanswered + overCap > 0 ? "unavailable" : "done";
    if (unanswered + overCap > 0) {
      unavailable = lookupUnavailableMessage({ unanswered, overCap, planned: planned.length });
    }
  }
  sortSignals(signals);
  const kept = signals.slice(0, MAX_DEPENDENCY_SIGNALS);
  const unread = [...analysis.unread.entries()]
    .map(([path, reason]) => ({ path, reason }))
    .sort((a, b) => byCodeUnit(a.path, b.path));
  const messages: Message[] = [
    ...dependencySignalMessages(signals, settings),
    ...(unavailable === null ? [] : [unavailable]),
    ...(unread.length === 0
      ? []
      : [
          checkIncompleteMessage(
            unread.map((file) => ({
              ...file,
              included: analysis.unreadIncludes.has(file.path),
              linked: analysis.unreadLinks.has(file.path),
            })),
          ),
        ]),
  ];
  return {
    report: {
      checked: analysis.checked,
      lookups,
      signals: kept,
      ...(signals.length > kept.length ? { truncated: signals.length - kept.length } : {}),
      ...(unread.length === 0 ? {} : { unread: unread.slice(0, MAX_DEPENDENCY_UNREAD) }),
    },
    messages,
  };
}
