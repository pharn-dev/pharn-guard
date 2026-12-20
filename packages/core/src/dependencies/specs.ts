import type { LockSource, SourceKind } from "./types.js";
import { isAllowedRegistryUrl, isPlainRegistryUrl } from "./urls.js";

const GIT_PREFIXES = ["git+", "git:", "git@", "github:", "gitlab:", "bitbucket:", "gist:"];
/** A dot alone starts a path too (`..`, `.hidden`), as npm and pnpm read it: no range and no tag starts with one. */
const FILE_PREFIXES = ["file:", "link:", "portal:", ".", "/", "~/", "exec:"];

/** The registry `jsr:` specs install from (npm, pnpm and yarn fetch them as `@jsr/…` packages there). */
export const JSR_REGISTRY_URL = "https://npm.jsr.io/";

/** The registry pnpm 11 and later ask for a `gh:` spec, as for a `gh:` key of their lockfile. */
export const GITHUB_REGISTRY_URL = "https://npm.pkg.github.com/";

/** `gh:` with a range or tag, or a package and one: what pnpm reads from that registry. `gh:owner/repo` is none. */
const GITHUB_PACKAGE = /^gh:(?:(?:@[^/@:#]+\/)?[^/@:#]+@)?[^/@:#]*$/i;

/** Where an npm spec points; `registry` is set for `jsr:` only. */
export interface NpmSpecClass {
  kind: SourceKind;
  allowedUrl?: boolean;
  /**
   * The URL, when it is not the spec as written: for `jsr:` and pnpm's `gh:`, the registry URL, so that an allowed host
   * (`npm.jsr.io`, `npm.pkg.github.com`) can accept it; for an alias or a patch of a URL, the URL inside.
   */
  url?: string;
  /** For `jsr:`: names the registry in the D05 detail. */
  registry?: "jsr";
}

/** The most aliases and patches one spec is read through; yarn writes one, or two for a patch of an alias. */
const MAX_WRAPPERS = 8;

/**
 * A `name@spec` text split as yarn splits it: a scope ends at the first `/`, whatever it holds, and the name at the first
 * `@` after it (`@a@b:1/c@^1` is `@a@b:1/c`, which no registry has). Null when the text is not of that form.
 */
export function splitSpec(text: string): { name: string; spec: string } | null {
  const match = /^((?:@[^/]+\/)?[^@/]+)@(.*)$/s.exec(text);
  return match === null ? null : { name: match[1] as string, spec: match[2] as string };
}

/**
 * The package and the spec of it that an `npm:` alias (`npm:bar@^1`) or yarn's `patch:` (`patch:bar@npm%3A^1#./bar.patch`,
 * the part before the `#` percent-encoded) installs; null for any other spec. `unread` for a patch that cannot be decoded
 * and for text with a version that names no package.
 */
function wrappedSpec(spec: string): { name: string; spec: string } | "unread" | null {
  const text = spec.trim();
  let target: string;
  if (text.slice(0, 4).toLowerCase() === "npm:") target = text.slice(4);
  else if (text.slice(0, 6).toLowerCase() === "patch:") {
    const end = /#|::/.exec(text)?.index ?? text.length;
    try {
      target = decodeURIComponent(text.slice(6, end));
    } catch {
      return "unread";
    }
  } else return null;
  return splitSpec(target) ?? (target.includes("@", 1) ? "unread" : null);
}

/**
 * What a spec installs once its aliases and patches are taken off, as yarn does (`npm:foo@npm:bar@^1` is `bar`, never
 * `foo`): the package it ends at, null when the spec names none, and that package's own spec. `unread` when a patch
 * or an alias cannot be read or there are more than `MAX_WRAPPERS`.
 */
function innermostSpec(spec: string): { name: string | null; spec: string } | "unread" {
  let at: { name: string | null; spec: string } = { name: null, spec };
  for (let i = 0; i <= MAX_WRAPPERS; i++) {
    const inner = wrappedSpec(at.spec);
    if (inner === "unread") return inner;
    if (inner === null) return at;
    at = inner;
  }
  return "unread";
}

/**
 * The package an `npm:` alias installs (`npm:bar@^1` is `bar`, `npm:@s/bar` is `@s/bar`, `npm:foo@npm:bar@^1` is
 * `bar`); null for any other spec.
 */
export function npmAliasTarget(spec: string): string | null {
  const text = spec.trim();
  if (!text.toLowerCase().startsWith("npm:")) return null;
  const inner = innermostSpec(text);
  return (inner === "unread" ? null : inner.name) ?? text.slice(4);
}

/** The package yarn's `patch:` installs, when it is not `name`, the dependency's own; null for that and any other spec. */
export function npmPatchTarget(spec: string, name: string): string | null {
  const text = spec.trim();
  if (!text.toLowerCase().startsWith("patch:")) return null;
  const inner = innermostSpec(text);
  return inner === "unread" || inner.name === name ? null : inner.name;
}

/**
 * Whether a spec is pnpm's `workspace:` with a path (`workspace:./ui`, `workspace:../ui`): pnpm links that directory, also
 * when the workspace does not list it. Never a range: none starts with a dot, a slash or a drive letter and a colon.
 */
export function isWorkspacePath(spec: string): boolean {
  return /^workspace:(?:[./\\]|~[/\\]|[a-z]:)/i.test(spec.trim());
}

/** The path of such a spec, with `/` between its parts; null for any other spec. */
export function workspacePath(spec: string): string | null {
  return isWorkspacePath(spec) ? spec.trim().slice("workspace:".length).replaceAll("\\", "/") : null;
}

/**
 * Whether an `npm:` spec holds another `:`, as a nested alias does (`npm:foo@npm:bar@^1`, `npm:foo@workspace:bar@^1`).
 * Yarn classic asks the registry for the package after the last one, whatever stands before it, so it does not install
 * what `classifyNpmSpec` and `npmAliasTarget` read.
 */
export function isNestedAlias(spec: string): boolean {
  const text = spec.trim();
  return text.slice(0, 4).toLowerCase() === "npm:" && text.includes(":", 4);
}

/** Whether a spec installs a package of the repository's own workspace: `workspace:…`, also inside an alias or a patch. */
export function isWorkspaceSpec(spec: string): boolean {
  const inner = innermostSpec(spec);
  return inner !== "unread" && inner.spec.trim().toLowerCase().startsWith("workspace:");
}

/**
 * Every package a spec names besides its dependency: in its aliases and patches, and `bar` in `workspace:bar@*` (pnpm's
 * alias), also inside one.
 */
export function wrappedPackages(spec: string): string[] {
  const names: string[] = [];
  let at = spec;
  for (let i = 0; i <= MAX_WRAPPERS; i++) {
    const inner = wrappedSpec(at);
    if (inner === null || inner === "unread") break;
    names.push(inner.name);
    at = inner.spec;
  }
  const linked = /^workspace:([^@]+)@/i.exec(at.trim())?.[1];
  return linked === undefined ? names : [...names, linked];
}

/**
 * What follows `npm:` when the spec names no package with a version (`npm:^1.0.0`, `npm:latest`, `npm:bar`); null for an
 * alias with a version (`npm:bar@^1`), a scoped target and any other spec. Package managers do not agree on what it
 * means (see `lookupNames`).
 */
export function npmBareSelector(spec: string): string | null {
  const text = spec.trim();
  if (!text.toLowerCase().startsWith("npm:")) return null;
  const selector = text.slice(4).trim();
  return selector.includes("@") ? null : selector;
}

/** Whether a text with no operator is one semver version or x-range: `1`, `v1.2`, `1.x`, `x`, `1.2.3-beta.1`. */
export function isVersionLike(text: string): boolean {
  return /^v?(?:\d+|x)(?:\.(?:\d+|x)(?:\.(?:\d+|x)(?:-[\da-z.-]+)?)?)?$/i.test(text);
}

const isAsciiLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** Where an `npm:` or `patch:` spec points: where the spec inside it does, or a registry when it wraps none (`npm:^1`). */
function classifyWrapped(spec: string): NpmSpecClass {
  const inner = innermostSpec(spec);
  if (inner === "unread") return { kind: "url", allowedUrl: false };
  if (inner.name === null) return { kind: "registry" };
  const inside = classifyNpmSpec(inner.spec);
  return inside.kind === "url" ? { url: inner.spec.trim(), ...inside } : inside;
}

/**
 * Where an npm dependency spec points: a registry (a semver range, a dist-tag, `workspace:`, `catalog:`, and an `npm:`
 * alias or yarn's `patch:` of one of these), a git repository (`git+…`, `git:`, `github:` and the other hosted-git
 * prefixes, `ssh:`, the `user@host:path` form and the `owner/repo` shorthand), a URL (an http or https tarball,
 * `https:host/x`, any other scheme, and `jsr:`, which installs from `npm.jsr.io`) or a local path (`file:`, `link:`, `portal:`, a relative,
 * absolute or Windows path, a bare `.tgz`). By prefix only, case-insensitive. After the registry protocols, any spec that
 * holds a `:` or a `/` is off the registry: a semver range and a dist-tag hold neither (CORE-115).
 */
export function classifyNpmSpec(spec: string): NpmSpecClass {
  const text = spec.trim();
  const lower = text.toLowerCase();
  if (GIT_PREFIXES.some((prefix) => lower.startsWith(prefix))) return { kind: "git" };
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return { kind: "url", allowedUrl: isPlainRegistryUrl(text) };
  }
  if (FILE_PREFIXES.some((prefix) => lower.startsWith(prefix))) return { kind: "file" };
  if (lower.startsWith("workspace:") || lower.startsWith("catalog:")) return { kind: "registry" };
  if (lower.startsWith("npm:") || lower.startsWith("patch:")) return classifyWrapped(text);
  if (lower.startsWith("jsr:")) return { kind: "url", allowedUrl: false, url: JSR_REGISTRY_URL, registry: "jsr" };
  if (GITHUB_PACKAGE.test(text)) return { kind: "url", allowedUrl: false, url: GITHUB_REGISTRY_URL };
  // A `#ref` (`owner/repo#semver:^1`) is a git committish; the `:` and `/` that matter come before it.
  const hash = text.indexOf("#");
  const colon = (hash === -1 ? text : text.slice(0, hash)).indexOf(":");
  if (colon !== -1) {
    // `C:\x` and `C:/x`: a Windows path.
    if (colon === 1 && isAsciiLetter(text.charCodeAt(0)) && (text[2] === "\\" || text[2] === "/")) {
      return { kind: "file" };
    }
    // `ssh://…`, and `user@host:path` (git's scp-like form): an `@` before the first `:`.
    if (lower.startsWith("ssh:") || text.slice(0, colon).includes("@")) return { kind: "git" };
    // `https:host/x`, `http:host/x` and every other scheme: a URL, never on an allowed registry (no `//`).
    return { kind: "url", allowedUrl: false };
  }
  if (text.includes("/")) {
    // `@scope/x` as a spec is a local path to npm; `owner/repo` and `owner/repo#ref` are GitHub.
    return { kind: text.startsWith("@") ? "file" : "git" };
  }
  // A `:` only after a `#`: no registry version holds one either.
  if (text.includes(":")) return { kind: "url", allowedUrl: false };
  if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) return { kind: "file" };
  return { kind: "registry" };
}

/**
 * The source of a lockfile's resolved location (npm `resolved`, yarn `resolved`, a pnpm `tarball`, a Python source URL):
 * an http or https URL (allowed when it is https on a registry host), a git location, or anything else, which is a
 * local path.
 */
export function sourceOfResolved(text: string): LockSource {
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  if (GIT_PREFIXES.some((prefix) => lower.startsWith(prefix)) || lower.startsWith("ssh://")) {
    return { kind: "git", text: trimmed };
  }
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    return { kind: "url", allowed: isAllowedRegistryUrl(trimmed), text: trimmed };
  }
  return { kind: "file", text: trimmed };
}

/** Whether a D05 finding applies to a declared spec: any non-registry kind, except an https URL on a registry host. */
export function isOffRegistry(kind: SourceKind, allowedUrl: boolean | undefined): boolean {
  if (kind === "registry") return false;
  if (kind === "url") return allowedUrl !== true;
  return true;
}
