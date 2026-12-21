import type { FixHint } from "../fix/table.js";

/** The package ecosystems dependency safety reads (A13). Go is not read yet (docs/LIMITS.md). */
export type DependencyEcosystem = "npm" | "pypi";

/** The dependency safety signals: D01 to D05 (AGENT-PR-RULES-SPEC §2). */
export type DependencySignalId = "D01" | "D02" | "D03" | "D04" | "D05";

/** How hard a dependency finding bites: `block` fails the check, `warn` warns. */
export type DependencySeverity = "block" | "warn";

/**
 * One finding of dependency safety, as the report carries it. `name` and `version` are the package name and the version
 * spec from the manifest or lockfile, present only when they pass a strict allow-list (see names.ts); `detail` is fixed
 * words, counts and numbers, never file text.
 */
export interface DependencySignal {
  id: DependencySignalId;
  severity: DependencySeverity;
  ecosystem: DependencyEcosystem;
  name?: string;
  version?: string;
  path: string;
  /** 1-based line at HEAD, or null. */
  line: number | null;
  detail: string;
  /** How to fix it (since 0.9.0); set by `buildReport`. */
  fix?: FixHint;
}

/** Where a dependency comes from: a registry, or a source outside every registry (the D05 kinds). */
export type SourceKind = "registry" | "git" | "url" | "file";

/** One dependency a manifest declares. */
export interface ManifestDependency {
  /** The package name as written; for a requirement line with no name, the line's text (never reported). */
  name: string;
  /** Whether `name` is a real package name. */
  named: boolean;
  /** The version spec as written ("" when none). */
  spec: string;
  /**
   * The section it is declared in, e.g. `dependencies`, `devDependencies`, `project.dependencies`, or one of the
   * package.json override fields `overrides`, `resolutions` and `pnpm.overrides`.
   */
  section: string;
  /**
   * For an override: the selector it is declared under (the key as written for a top-level npm override, a yarn
   * resolution and a pnpm override; for npm's nested `{"a": {"b": …}}`, a digest of the parent path, `>` and `b`), which
   * tells two overrides of one package apart. `name` is then the package the override replaces (for a `.` key, the
   * parent's). For the second and later items of a pyproject.toml array of sources (uv's multiple sources, poetry's
   * multiple constraints): the name, a NUL and the item's position, which tells the items of one dependency apart. For a
   * requirement only uv's reading of a requirements file holds: the name, a NUL and `uv`.
   */
  key?: string;
  line: number;
  /** Where the spec points. */
  kind: SourceKind;
  /** For kind `url`: whether the URL is https on a public registry host, of any ecosystem (check.ts judges which). */
  allowedUrl?: boolean;
  /**
   * For kind `url`: the URL as written (for `jsr:`, `https://npm.jsr.io/`; for an alias or a patch of a URL, the URL in
   * it), so a host the run allows can be applied to it later. For a Python requirement, with what follows it unless it is
   * a plain public registry URL (`requirementUrl`).
   */
  url?: string;
  /** For a `jsr:` spec: names the registry in the D05 detail. */
  registry?: "jsr";
  /**
   * The whole text, when it holds something filled in before it is read, so the file does not say what is installed: in a
   * requirements file an environment variable (`${NAME}`), in a pyproject.toml a field of the build backend
   * (`{env:NAME}`). D05 whatever `kind` is, and any change of the text is a change of the dependency.
   */
  variable?: string;
}

/**
 * A package index a manifest adds: an index or find-links option of a requirements file (`--index-url`, `-i`,
 * `--extra-index-url`, `-f`), or the url of a pyproject.toml poetry source, uv index or uv index key. Or, with `include`,
 * a list of requirements it reads from a URL (`-r https://…`).
 */
export interface IndexOption {
  url: string;
  line: number;
  allowed: boolean;
  /** For pyproject.toml: the table or key it is declared in (`tool.poetry.source`, `tool.uv.index`, `tool.uv.index-url`, …), named in the D05 detail. */
  table?: string;
  /** For a requirements file: what `-r` (`requirements`) or `-c` includes, at a URL or at a location a variable names. */
  include?: "requirements" | "constraints";
  /** For a requirements file: the URL holds an environment variable (see `ManifestDependency.variable`): always D05. */
  variable?: true;
}

/** A file a requirements file includes by its path, with `-r` (`requirements`) or `-c`. */
export interface RequirementInclude {
  /** The path as written, relative to the file that has it. */
  file: string;
  include: "requirements" | "constraints";
  line: number;
}

/** A parsed manifest. `peer` sections are declared but never installed, so the lockfile checks skip them. */
export interface ParsedManifest {
  ecosystem: DependencyEcosystem;
  deps: ManifestDependency[];
  indexes: IndexOption[];
  /** For a requirements file: the files it includes by their path. */
  includes?: RequirementInclude[];
  /** For a requirements file: it has a line that pip takes for no requirement (`KEY=value`), so pip installs none of it. */
  refused?: true;
}

/**
 * The source of one lockfile entry. `link` (a workspace link or the project itself) is never flagged; its `target` is the
 * directory as written, relative to the lockfile's, absent when the entry names none.
 */
export type LockSource =
  | { kind: "registry" }
  | { kind: "url"; allowed: boolean; text: string }
  | { kind: "git"; text: string }
  | { kind: "file"; text: string }
  | { kind: "link"; target?: string };

/**
 * A file URL a lockfile records for a package, which the package manager downloads it from: uv.lock's `sdist` and
 * `wheels`, and each archive of a tool in a pnpm-lock.yaml. `allowed`: for uv, https on the host of the package's registry
 * or source URL, or on a file host of that registry (`REGISTRY_FILE_HOSTS`), with no user name, password or port; for a
 * tool, the URL pnpm writes (`toolArchive`). A host the run allows is applied in check.ts.
 */
export interface LockArtifact {
  kind: "sdist" | "wheel" | "archive";
  url: string;
  allowed: boolean;
  /** For an archive of a tool: the integrity beside its URL, which D04 compares. Absent when there is none, and for uv. */
  integrity?: string;
  /** 1-based line of the URL. */
  line: number;
}

/** One resolved package of a lockfile. */
export interface LockEntry {
  /** The entry's key: its path (package-lock.json), package key (pnpm), header (yarn) or name@version (Python). */
  key: string;
  /** The package it installs: for an alias (`foo@npm:bar@^1`), the target (`bar`), the name a registry knows it by. */
  name: string | null;
  /** The other names it is installed under: the aliases of a yarn.lock or package-lock.json v1 entry. Absent when none. */
  aliases?: string[];
  version: string | null;
  /** The integrity or checksum as written, or null. */
  integrity: string | null;
  source: LockSource;
  /** Yarn berry only: the `resolution` as written. */
  resolution?: string;
  /**
   * uv.lock, for a registry or URL source: the `url` of its `sdist` and of each `wheels` item, in file order;
   * pnpm-lock.yaml, for a tool pnpm downloads itself: the `url` of each archive. Absent for every other format and
   * source; D05 judges them with the source (CORE-9 R4.8).
   */
  artifacts?: LockArtifact[];
  /**
   * yarn.lock only, for an entry that installs an archive by its URL for ranges of a registry: the names in its header and
   * what it installs. Its key lists every range that asks for the package, so a range added or dropped elsewhere changes
   * the key and nothing it installs.
   */
  locator?: string;
  /** yarn.lock only: every `name@spec` its header names. */
  ranges?: string[];
  /**
   * npm's formats: what `integrity` is the hash of, whatever key the entry has (a yarn header, an install path, a pnpm key
   * with peers). Absent for a link and where the entry does not say.
   */
  hashed?: string;
  /** Whether the package manager itself may leave the integrity of such an entry out. */
  hashOptional?: true;
  /**
   * yarn.lock only: the dependencies the entry names by a source off every registry and the lockfile has no entry for, in
   * file order. yarn installs such a dependency from there. Absent when none.
   */
  unlisted?: UnlistedDependency[];
  line: number;
}

/** A dependency that only another lockfile entry names. `url` is set for a URL, so an allowed host can be applied to it. */
export interface UnlistedDependency {
  name: string;
  spec: string;
  kind: Exclude<SourceKind, "registry">;
  url?: string;
  /** 1-based line of the dependency. */
  line: number;
}

/**
 * What a lockfile pins for the manifests it governs. `importers` maps a manifest directory (relative to the lockfile's
 * directory, `""` for the same directory) to the specifier of each declared name; null when the format records no
 * specifiers (package-lock.json v1). `specs` holds every `name@spec` a yarn.lock header names; `names` every package
 * name a Python lockfile resolves (normalized). `links` (pnpm only, which has no entry for them) maps an importer's
 * directory to the `link:` path, relative to that directory, of each package it links. `unlinked` (pnpm only) holds every
 * name an importer resolves to anything but one `link:` path, a missing version included. `bound` (yarn berry only) maps
 * each `name@spec` a header binds to the package that declares it (`::locator=…`, for a relative path) to those packages'
 * locators.
 */
export interface ParsedLockfile {
  ecosystem: DependencyEcosystem;
  format: "package-lock" | "pnpm" | "yarn" | "yarn-berry" | "poetry" | "uv";
  entries: LockEntry[];
  importers: Map<string, Map<string, string>> | null;
  specs: Set<string> | null;
  names: Set<string> | null;
  bound?: Map<string, Set<string>>;
  links?: Map<string, Map<string, string>>;
  unlinked?: Set<string>;
  /**
   * pnpm only: by importer directory, then by name, the other packages the lockfile shows for a `catalog:` dependency
   * (`catalogTarget`), whose real spec is in pnpm-workspace.yaml; and the overrides pnpm applied, by selector, from package.json and pnpm-workspace.yaml, with the
   * specs their catalog entries stand for.
   */
  catalogued?: Map<string, Map<string, ManifestDependency[]>>;
  overrides?: Map<string, ManifestDependency>;
  /**
   * pnpm only: the specs of the overrides that replace a project's own dependency, by its name. The importer records such
   * a spec in place of the manifest's, and nothing at all for `-`, which removes the dependency.
   */
  overrideSpecs?: Map<string, Set<string>>;
  /**
   * pnpm only: the overrides `parent>name` and `parent@range>name`, by `name`. pnpm replaces the dependency of the project
   * whose package.json is named `parent` (with a version in `range`), and the importer of that project records the spec.
   */
  parentOverrideSpecs?: Map<string, ParentOverride[]>;
  /** pnpm only: the dependencies an importer asks for by a range or tag of their own name and resolves to another package. */
  swapped?: SwappedDependency[];
}

/** A pnpm override that names the project whose dependency it replaces (`parentOverrideSpecs`). */
export interface ParentOverride {
  parent: string;
  range: string | null;
  spec: string;
}

/** A dependency `name` of the importer in `dir` that the lockfile installs as `installed`, another package. */
export interface SwappedDependency {
  dir: string;
  name: string;
  installed: string;
  line: number;
}
