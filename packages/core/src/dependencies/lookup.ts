import type { PolicyRegistry } from "../policy/types.js";
import type { TestSourceSide } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { isReportableNpmName, isReportablePypiName, isScopedNpmName, normalizePypiName } from "./names.js";
import { isOverrideSection } from "./npmManifest.js";
import { isCatalogSpec } from "./pnpmCatalogs.js";
import { isRuntimeSpec } from "./pnpmTools.js";
import {
  isVersionLike,
  isWorkspaceSpec,
  npmAliasTarget,
  npmBareSelector,
  npmPatchTarget,
  wrappedPackages,
} from "./specs.js";
import type { DependencyEcosystem, ManifestDependency, ParsedLockfile } from "./types.js";
import { publicUrlPackage } from "./urls.js";

/** The most packages one run looks up (each npm package is one or two requests, a PyPI package one). */
export const MAX_LOOKUPS = 50;

/** One package to look up: the ecosystem and the name as the registry knows it. */
export interface PlannedLookup {
  ecosystem: DependencyEcosystem;
  name: string;
}

/** What the Action found for one planned package (see registry.ts). Times are milliseconds since the epoch. */
export interface DependencyLookupResult {
  ecosystem: DependencyEcosystem;
  name: string;
  outcome: "found" | "not-found" | "unavailable";
  /** For `found`: the first-publish time, or null when the answer did not say. */
  firstPublished?: number | null;
  /** For a `found` npm package: last week's downloads, null when the API had no count, absent when not asked. */
  weeklyDownloads?: number | null | "unavailable";
}

/** The registry lookups of a run: the HEAD commit time (from git, never the clock) and one result per planned package. */
export interface DependencyLookups {
  headTime: number | null;
  results: readonly DependencyLookupResult[];
  /**
   * The `siblingManifests` the plan asked for, as the merge base has them, so the report judges the same packages the
   * plan did. Absent when the plan asked for none.
   */
  siblings?: TestSourceSide | undefined;
}

/** One name a package manager may ask a public registry for when it installs a dependency. */
export interface LookupName {
  name: string;
  /**
   * `own`: the dependency's own name, with a range, version or tag; `alias`: the target of an npm alias; `url`: the
   * package a direct URL on the public registry names, which the install asks that registry for.
   */
  from: "own" | "alias" | "url";
  /** Only some package managers read the spec this way and nothing says which one is used: a 404 is then no D01. */
  tentative?: true;
}

/**
 * The format of a lockfile that governs a manifest, for `npm:` specs with no package name; null when it was not read and
 * its file name does not tell, or stands for no lockfile.
 */
export type GoverningLock = ParsedLockfile["format"] | null;

/** Whether yarn classic, or a package manager no lockfile names, may install a manifest's dependencies. */
export const mayBeYarnClassic = (locks: readonly GoverningLock[]): boolean =>
  locks.length === 0 || locks.some((format) => format === null || format === "yarn");

/**
 * The readings of `npm:<selector>` with no package name and version. Yarn berry reads a range, a version or a tag of the
 * dependency itself. npm, yarn classic and pnpm read a package called `<selector>` (`1.0.0` and `latest` are packages on
 * registry.npmjs.org), but a later pnpm reads a range or version as berry does. Its lockfile could tell which one it was,
 * but the pull request writes it, so a version is looked up both ways there, as with no lockfile. A
 * selector no package can be called is the dependency's own in every one. With no lockfile to tell, a word is an alias,
 * as documented, so that the key, which may be private, is not sent.
 */
function bareSelectorNames(dep: ManifestDependency, selector: string, locks: readonly GoverningLock[]): LookupName[] {
  // npm accepts no new name with a `~`, and `~1.2` is a range.
  if (!isReportableNpmName(selector) || selector.includes("~")) return [{ name: dep.name, from: "own" }];
  const version = isVersionLike(selector);
  let own = false;
  let target: "certain" | "tentative" | null = null;
  for (const format of locks.length === 0 ? [null] : locks) {
    if (format === "yarn-berry") own = true;
    else if (version && (format === null || format === "pnpm")) {
      own = true;
      target ??= "tentative";
    } else target = "certain";
  }
  return [
    ...(own ? [{ name: dep.name, from: "own" as const }] : []),
    ...(target === null
      ? []
      : [{ name: selector, from: "alias" as const, ...(target === "tentative" ? { tentative: true as const } : {}) }]),
  ];
}

/**
 * The names the public registry is asked for when an added dependency is installed, less those never looked up: a scoped
 * npm name (it may name a private package) and a name that fails the allow-list. An `npm:` alias is its target and a
 * direct URL on the public registry the package it names, never the key, which is a local name and may be private.
 * `workspace:` packages, inside an alias or a patch too, a runtime pnpm downloads itself and every other git, URL and
 * path spec have none. An override names a package already in the tree, so only a package its value brings in counts.
 * PyPI names are normalized. `locks` are the lockfiles that govern the manifest. More than one name only when the tools
 * in question read the spec differently; each name once.
 */
export function lookupNames(
  ecosystem: DependencyEcosystem,
  dep: ManifestDependency,
  locks: readonly GoverningLock[] = [],
): LookupName[] {
  const asked = specNames(ecosystem, dep, locks).flatMap((found) => {
    if (found.from === "own" && (!dep.named || isOverrideSection(dep.section))) return [];
    if (ecosystem === "pypi") {
      return isReportablePypiName(found.name) ? [{ ...found, name: normalizePypiName(found.name) }] : [];
    }
    return isReportableNpmName(found.name) && !isScopedNpmName(found.name) ? [found] : [];
  });
  return asked.filter((found, i) => asked.findIndex(({ name }) => name === found.name) === i);
}

/** An added dependency, or one whose spec changed, and the lockfiles that govern its manifest. */
export interface AddedDependency {
  ecosystem: DependencyEcosystem;
  dep: ManifestDependency;
  locks?: readonly GoverningLock[];
  /** Only a lockfile shows it, not a manifest: it is looked up after the declared ones (`planLookups`). */
  shown?: true;
  /**
   * For a dependency that was there with another spec: what the base manifest declared, and, for each lockfile that
   * governs the manifest, the packages it installs from an explicit public registry URL.
   */
  changed?: { was: ManifestDependency; onRegistry: ReadonlyArray<ReadonlySet<string>> };
}

/**
 * The names of `lookupNames` that are new with the change: all of them for an added dependency; for a changed one, those
 * its old spec did not ask for, both specs read as each governing lockfile's package manager reads them. A version change
 * of the same package, also through an override, so has none. Two things differ from an added dependency:
 *
 * - Its own name, when it is new, was the key of an alias, a workspace package or a git, URL or path dependency, so it may
 *   be private, and so may a package the old spec names and did not take from a registry: `bar` in pnpm's `workspace:bar@*`
 *   and in an alias or a patch of a `workspace:`, git, URL or path source. A range, an alias or a patch of either counts
 *   only when a governing lockfile installs it from an explicit public registry URL.
 * - A direct URL on the public registry counts even for the same package, unless the old spec was such a URL too: a range
 *   may have installed a private package of that name.
 */
export function newLookupNames({ ecosystem, dep, locks = [], changed }: AddedDependency): LookupName[] {
  const names = lookupNames(ecosystem, dep, locks);
  if (changed === undefined) return names;
  const { was } = changed;
  const nameOf = (name: string) => (ecosystem === "pypi" ? normalizePypiName(name) : name);
  const same = (old: LookupName, found: LookupName) =>
    nameOf(old.name) === found.name && old.tentative !== true && (found.from !== "url" || old.from === "url");
  const isNew = (found: LookupName) =>
    (locks.length === 0 ? [null] : locks).some(
      (lock) =>
        lookupNames(ecosystem, dep, [lock]).some(({ name }) => name === found.name) &&
        !specNames(ecosystem, was, [lock]).some((old) => same(old, found)),
    );
  const held = was.kind === "registry" && !isWorkspaceSpec(was.spec) ? [] : wrappedPackages(was.spec);
  const movedToYarnCatalog =
    ecosystem === "npm" &&
    isCatalogSpec(dep.spec) &&
    was.kind === "registry" &&
    !isWorkspaceSpec(was.spec) &&
    !isCatalogSpec(was.spec);
  const maySend = ({ name, from }: LookupName) => {
    if (movedToYarnCatalog && from === "own" && name === nameOf(dep.name)) {
      return changed.onRegistry.some((installed) => installed.has(name));
    }
    return (
      from === "url" ||
      (name !== nameOf(dep.name) && !held.includes(name)) ||
      changed.onRegistry.some((installed) => installed.has(name))
    );
  };
  return names.filter((found) => maySend(found) && isNew(found));
}

/**
 * The dependencies by the name (`ecosystem:name`) each is looked up by (`newLookupNames`), less the names in
 * `offRegistry`, except where the dependency is a URL on the public registry: the install asks that registry for it by
 * that URL.
 */
export function dependenciesByLookup<T extends AddedDependency>(
  added: readonly T[],
  offRegistry: ReadonlySet<string>,
): Map<string, Array<{ added: T; name: LookupName }>> {
  const byKey = new Map<string, Array<{ added: T; name: LookupName }>>();
  for (const each of added) {
    for (const name of newLookupNames(each)) {
      const key = `${each.ecosystem}:${name.name}`;
      if (name.from !== "url" && offRegistry.has(key)) continue;
      const known = byKey.get(key);
      if (known === undefined) byKey.set(key, [{ added: each, name }]);
      else known.push({ added: each, name });
    }
  }
  return byKey;
}

/** The packages a spec asks a registry for, as written, before anything is left out. */
function specNames(
  ecosystem: DependencyEcosystem,
  dep: ManifestDependency,
  locks: readonly GoverningLock[],
): LookupName[] {
  if (dep.kind === "url") {
    const name = dep.url === undefined ? null : publicUrlPackage(ecosystem, dep.url);
    return name === null ? [] : [{ name, from: "url" }];
  }
  if (dep.kind !== "registry") return [];
  if (ecosystem === "npm") {
    if (isWorkspaceSpec(dep.spec) || isRuntimeSpec(dep.name, dep.spec)) return [];
    const selector = npmBareSelector(dep.spec);
    if (selector !== null) return bareSelectorNames(dep, selector, locks);
    // A patch of another package installs that one, so it is its target like an alias.
    const target = npmAliasTarget(dep.spec) ?? npmPatchTarget(dep.spec, dep.name);
    if (target !== null) return [{ name: target, from: "alias" }];
  }
  return [{ name: dep.name, from: "own" }];
}

/**
 * The packages to look up, once each, in ecosystem then name order, and how many more there were than `MAX_LOOKUPS`. Over
 * that many, the ones a manifest declares go first, so that entries only a lockfile shows push none of them out.
 * `added` are the dependencies the pull request added, and those whose spec it changed (a version change of a package
 * already there is not looked up: the package was there before, see `newLookupNames`), and that no lockfile links to a
 * workspace package of the repository; `offRegistry` names (`ecosystem:name`) a lockfile read at HEAD resolves outside
 * the public registries and not also, by an explicit URL, on one, are left out (a private package name must not reach a
 * public registry; D05 judges the new and moved entries), except the package a declared URL names on the public
 * registry, which the install asks for by that URL; so are ecosystems the org policy's `dependencies.registries` leaves
 * out.
 */
export function planLookups(
  added: readonly AddedDependency[],
  offRegistry: ReadonlySet<string>,
  registries: readonly PolicyRegistry[],
): { planned: PlannedLookup[]; overCap: number } {
  const all = [...dependenciesByLookup(added, offRegistry).values()]
    .map((found) => {
      const { added, name } = found[0] as (typeof found)[number];
      const isDeclared = found.some((each) => each.added.shown !== true);
      return { planned: { ecosystem: added.ecosystem, name: name.name }, isDeclared };
    })
    .filter(({ planned }) => registries.includes(planned.ecosystem));
  const inOrder = (a: PlannedLookup, b: PlannedLookup) =>
    byCodeUnit(a.ecosystem, b.ecosystem) || byCodeUnit(a.name, b.name);
  all.sort((a, b) => Number(b.isDeclared) - Number(a.isDeclared) || inOrder(a.planned, b.planned));
  const planned = all.slice(0, MAX_LOOKUPS).map((each) => each.planned);
  return { planned: planned.sort(inOrder), overCap: Math.max(0, all.length - MAX_LOOKUPS) };
}
