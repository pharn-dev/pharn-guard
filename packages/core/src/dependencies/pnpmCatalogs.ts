import { isReportableNpmName } from "./names.js";
import { npmDependency } from "./npmManifest.js";
import { npmAliasTarget } from "./specs.js";
import type { ManifestDependency, ParsedLockfile } from "./types.js";

/** Whether a spec stands for a catalog entry: pnpm reads the real spec from pnpm-workspace.yaml, not from the manifest. */
export const isCatalogSpec = (spec: string): boolean => spec.trim().toLowerCase().startsWith("catalog:");

/** An override a pnpm lockfile lists. `npmjs:` is pnpm 11's name for the public npm registry, so it asks what `npm:` does. */
export function appliedOverride(name: string, spec: string, line: number, selector: string): ManifestDependency {
  return npmDependency(name, spec.replace(/^npmjs:/, "npm:"), "pnpm.overrides", line, selector);
}

const VERSION = "\\d+\\.\\d+\\.\\d+(?:[-+][\\dA-Za-z.+-]*)?";
const PLAIN_VERSION = new RegExp(`^${VERSION}$`);
/** `bar@1.0.0`, `/bar@1.0.0` (lockfile version 6) and, with the name pnpm 11 gives a registry, `bar@npmjs:1.0.0`. */
const PACKAGE_VERSION = new RegExp(`^/?((?:@[^/@]+/)?[^/@]+)@(?:([A-Za-z][\\w.-]*):)?(${VERSION})$`);
/** `bar@https://…`, `bar@file:…`: a package by its location. */
const PACKAGE_LOCATION = /^((?:@[^/@]+\/)?[^/@:]+)@[a-z][a-z\d+.-]*:/i;
const LOCATION = /^[a-z][a-z\d+.-]*:/i;

/**
 * The other package the version an importer lists for a `catalog:` dependency says is installed, as the alias that asks for
 * it (`npm:bar@1.0.0`, `npm:bar@https://…`). Null when the version names none that may be looked up: a plain version, one of
 * the dependency's own name, a link, and a registry only the settings name, which may be private. `unread` for a version in
 * no form pnpm writes, so that nothing is guessed from it.
 */
export function catalogTarget(
  name: string,
  version: string | null,
  line: number,
): ManifestDependency | null | "unread" {
  if (version === null) return "unread";
  const paren = version.indexOf("(");
  const id = paren === -1 ? version : version.slice(0, paren);
  if (PLAIN_VERSION.test(id)) return null;
  const [, other, registry, number] = PACKAGE_VERSION.exec(id) ?? [];
  if (other !== undefined) {
    if (!isReportableNpmName(other)) return "unread";
    if (other === name || (registry !== undefined && registry !== "npmjs")) return null;
    return npmDependency(name, `npm:${other}@${number}`, "dependencies", line);
  }
  if (PACKAGE_LOCATION.test(id)) return npmDependency(name, `npm:${id}`, "dependencies", line);
  if (!LOCATION.test(id)) return "unread";
  return /^link:/i.test(id) ? null : npmDependency(name, id, "dependencies", line);
}

/** The targets and overrides a pnpm lockfile shows for a dependency of the manifest in `dir`, or for an override. */
export function shownFor(dep: ManifestDependency, lock: ParsedLockfile | null, dir: string): ManifestDependency[] {
  if (dep.key === undefined) return lock?.catalogued?.get(dir)?.get(dep.name) ?? [];
  const applied = lock?.overrides?.get(dep.key);
  return applied === undefined ? [] : [applied];
}

/** A dependency with the spec a lockfile shows for it, at its own place in the manifest. */
export function asShown(
  dep: ManifestDependency,
  { spec, kind, url, allowedUrl }: ManifestDependency,
): ManifestDependency {
  return {
    ...dep,
    spec,
    kind,
    ...(url === undefined ? {} : { url }),
    ...(allowedUrl === undefined ? {} : { allowedUrl }),
  };
}

/** Which of `before` was there in the place of `dep`: the one of the same package, or undefined. */
export const samePackage = (before: readonly ManifestDependency[], dep: ManifestDependency) =>
  before.find((was) => npmAliasTarget(was.spec) === npmAliasTarget(dep.spec));

/**
 * The `catalog:` targets and overrides a pnpm lockfile shows that are new or changed, each with the one the merge base
 * showed in its place: the one of the same package, else any, else null.
 */
export function shownChanges(
  base: ParsedLockfile | null,
  head: ParsedLockfile,
): Array<{ dep: ManifestDependency; was: ManifestDependency | null }> {
  const places: Array<{ before: readonly ManifestDependency[]; after: readonly ManifestDependency[] }> = [];
  for (const [selector, dep] of head.overrides ?? []) {
    const was = base?.overrides?.get(selector);
    places.push({ before: was === undefined ? [] : [was], after: [dep] });
  }
  for (const [dir, names] of head.catalogued ?? []) {
    for (const [name, after] of names) places.push({ before: base?.catalogued?.get(dir)?.get(name) ?? [], after });
  }
  return places.flatMap(({ before, after }) => {
    const known = new Map(before.map((was) => [npmAliasTarget(was.spec), was]));
    const specs = new Set(before.map((was) => was.spec));
    return after
      .filter((dep) => !specs.has(dep.spec))
      .map((dep) => ({ dep, was: known.get(npmAliasTarget(dep.spec)) ?? before[0] ?? null }));
  });
}
