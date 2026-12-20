import { npmDependency, PACKAGE_EXTENSIONS, packageExtensionKey } from "./npmManifest.js";
import { parseYamlTree, type YamlNode } from "./pnpmLock.js";
import type { ManifestDependency, ParsedManifest } from "./types.js";
import { UNICODE_BLANK } from "./yarnLock.js";

/**
 * The dependencies a package manager's settings file declares: the catalogs of a `.yarnrc.yml` (yarn 4.10 and later) and
 * the `packageExtensions` of a `pnpm-workspace.yaml`. Every other setting is passed over. A text that holds neither the
 * setting's name nor an escape that could spell it declares nothing, however it is written; any other must be in the YAML
 * subset `parseYamlTree` reads, or the file is unread.
 */

/** The escapes of a double-quoted text that can hide a letter. */
const SPELLS_LETTERS = /\\[xuU\r\n]/;

/** The top-level settings of a text that may hold one called `name`; null when they cannot be read. */
function settingsWith(name: string, text: string): ReadonlyMap<string, YamlNode> | null {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!body.includes(name) && !SPELLS_LETTERS.test(body)) return new Map();
  if (UNICODE_BLANK.test(body)) return null;
  const root = parseYamlTree(body);
  if (root === null || root.items !== undefined) return null;
  return root.children ?? new Map();
}

/** The entries of a mapping, none for an absent or empty one; null for anything else. */
function entriesOf(node: YamlNode | undefined): ReadonlyMap<string, YamlNode> | null {
  if (node === undefined) return new Map();
  if (node.items !== undefined) return null;
  if (node.children !== null) return node.children;
  return ["", "{}", "null", "~"].includes(node.value) ? new Map() : null;
}

/** Whether a node is one plain or quoted text. */
const isText = (node: YamlNode): boolean =>
  node.children === null && node.items === undefined && !/^[{[]/.test(node.value);

const asManifest = (deps: ManifestDependency[]): ParsedManifest => ({ ecosystem: "npm", deps, indexes: [] });

const catalogKey = (catalog: string, name: string) => `${catalog}\u0000${name}`;

/**
 * The entries of the `catalog` and `catalogs` of a `.yarnrc.yml`, each a dependency keyed by its catalog (`""` for the
 * default one) and name. yarn fills in `${NAME}` there before it reads the file, so a value with one is `variable`.
 */
export function parseYarnCatalogs(text: string): ParsedManifest | null {
  const root = settingsWith("catalog", text);
  // yarn reads a file with this comment by another grammar.
  if (root === null || (root.size > 0 && /#\s+yarn\s+lockfile\s+v1/i.test(text))) return null;
  const named = entriesOf(root.get("catalogs"));
  if (named === null) return null;
  const catalogs: Array<[string, YamlNode | undefined]> = [["", root.get("catalog")], ...named];
  const deps: ManifestDependency[] = [];
  for (const [catalog, node] of catalogs) {
    const entries = entriesOf(node);
    if (entries === null) return null;
    // Settings of a plugin (yarn-plugin-catalogs' `options`), which yarn would refuse as a catalog: no entry is a spec.
    if (catalog !== "" && entries.size > 0 && [...entries.values()].every((entry) => !isText(entry))) continue;
    for (const [name, entry] of entries) {
      if (!isText(entry)) return null;
      const dep = npmDependency(name, entry.value, "catalog", entry.line, catalogKey(catalog, name));
      deps.push(entry.value.includes("${") ? { ...dep, variable: entry.value } : dep);
    }
  }
  return asManifest(deps);
}

/** What finds the entry of a `.yarnrc.yml`'s catalogs that a `catalog:` or `catalog:<name>` spec stands for. */
export function catalogLookup(catalogs: ParsedManifest): (dep: ManifestDependency) => ManifestDependency | undefined {
  const entries = new Map(catalogs.deps.map((entry) => [entry.key, entry]));
  return (dep) => entries.get(catalogKey(dep.spec.trim().slice("catalog:".length), dep.name));
}

/** The dependencies the `packageExtensions` of a `pnpm-workspace.yaml` give other packages, as in a package.json. */
export function parseWorkspaceExtensions(text: string): ParsedManifest | null {
  const root = settingsWith("packageExtensions", text);
  const extensions = root === null ? null : entriesOf(root.get("packageExtensions"));
  if (extensions === null) return null;
  const deps: ManifestDependency[] = [];
  for (const [selector, extension] of extensions) {
    const sections = entriesOf(extension);
    if (sections === null) return null;
    const keyOf = packageExtensionKey(selector);
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const entries = entriesOf(sections.get(section));
      if (entries === null) return null;
      for (const [name, entry] of entries) {
        if (!isText(entry)) return null;
        deps.push(npmDependency(name, entry.value, PACKAGE_EXTENSIONS, entry.line, keyOf(section, name)));
      }
    }
  }
  return asManifest(deps);
}
