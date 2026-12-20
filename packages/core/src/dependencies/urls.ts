import type { DependencyEcosystem } from "./types.js";

/**
 * The registry hosts a resolved or declared URL may point to without a D05 finding, by ecosystem: the public npm and PyPI
 * registries. A URL counts as on a registry only when it is https, names one of its ecosystem's hosts exactly, and carries
 * no user name, password or port. An npm package on a PyPI host, or a Python one on an npm host, is off its registry, and
 * so is a private registry (docs/LIMITS.md).
 */
export const REGISTRY_HOSTS: Readonly<Record<DependencyEcosystem, readonly string[]>> = {
  npm: ["registry.npmjs.org", "registry.yarnpkg.com"],
  pypi: ["pypi.org", "files.pythonhosted.org"],
};

/**
 * The public registry hosts of every ecosystem. The lockfile and manifest readers judge a URL by these; check.ts then
 * asks that it is on one of its own ecosystem's (`REGISTRY_HOSTS`).
 */
export const ALLOWED_RESOLVE_HOSTS: readonly string[] = [...REGISTRY_HOSTS.npm, ...REGISTRY_HOSTS.pypi];

/** The scheme and authority of a URL, by hand: `scheme://authority/...`; null when the text has no `://`. */
export function urlParts(url: string): { scheme: string; host: string; userinfo: boolean; port: boolean } | null {
  const sep = url.indexOf("://");
  if (sep <= 0) return null;
  const scheme = url.slice(0, sep).toLowerCase();
  for (let i = 0; i < scheme.length; i++) {
    const c = scheme.charCodeAt(i);
    const ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2d || c === 0x2e;
    if (!ok) return null;
  }
  let end = url.length;
  for (const stop of ["/", "?", "#"]) {
    const at = url.indexOf(stop, sep + 3);
    if (at !== -1 && at < end) end = at;
  }
  let authority = url.slice(sep + 3, end);
  const at = authority.lastIndexOf("@");
  const userinfo = at !== -1;
  if (userinfo) authority = authority.slice(at + 1);
  const colon = authority.indexOf(":");
  const port = colon !== -1;
  const host = (port ? authority.slice(0, colon) : authority).toLowerCase();
  return { scheme, host, userinfo, port };
}

/** Whether a URL is https on one of `hosts` (default `ALLOWED_RESOLVE_HOSTS`) with no user name, password or port. */
export function isAllowedRegistryUrl(url: string, hosts: readonly string[] = ALLOWED_RESOLVE_HOSTS): boolean {
  const parts = urlParts(url.trim());
  if (parts === null) return false;
  return parts.scheme === "https" && !parts.userinfo && !parts.port && hosts.includes(parts.host);
}

/** The public registries an ecosystem's package manager asks for a package by name. */
const PACKAGE_REGISTRY_HOSTS: Readonly<Record<DependencyEcosystem, readonly string[]>> = {
  npm: ["registry.npmjs.org", "registry.yarnpkg.com"],
  pypi: ["pypi.org"],
};

/**
 * The path segments of a URL, decoded once, without empty and `.` ones and with `..` resolved; null when undecodable. Tab,
 * CR and LF characters are dropped first, as URL parsers drop them.
 */
function pathSegments(url: string): string[] | null {
  const written = url.slice(url.indexOf("://") + 3).split(/[?#]/, 1)[0] as string;
  const path = written.replace(/[\t\r\n]/g, "");
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return null;
  }
  const segments: string[] = [];
  for (const part of decoded.split(/[/\\]/).slice(1)) {
    if (part === "..") segments.pop();
    else if (part !== "" && part !== ".") segments.push(part);
  }
  return segments;
}

/**
 * The unscoped package a lockfile's URL shows the install already asks the ecosystem's public registry for, or null. For
 * npm, the name a URL on the npm or yarn registry starts its path with, whatever the lockfile entry is called; for PyPI,
 * the entry's own `name` when the URL is the index `https://pypi.org/simple`, which is asked for every package resolved
 * from it. Only then may a name that the same lockfile also resolves privately be looked up. A scoped package's URL, or
 * one that cannot be decoded, shows nothing.
 */
export function publicPackageOf(ecosystem: DependencyEcosystem, url: string, name: string | null): string | null {
  const text = url.trim();
  if (!isAllowedRegistryUrl(text, PACKAGE_REGISTRY_HOSTS[ecosystem])) return null;
  const first = pathSegments(text)?.[0];
  if (ecosystem === "pypi") return first === "simple" ? name : null;
  return first === undefined || first.startsWith("@") ? null : first;
}

/** The longest declared URL that is read, in characters: no registry file's URL comes near it. */
const MAX_PLAIN_URL = 8192;

/**
 * The decoded path segments of a declared URL that is on one of `hosts` and spelled plainly, or null. Plain
 * is: at most `MAX_PLAIN_URL` characters; https, the host and a `/`; path segments of letters, digits and `. _ ~ ! * ' ( ) @ + -` (`!`, `+`, `@` and a scope's
 * `/` also as `%21`, `%2B`, `%40` and `%2F`), none empty, `.` or `..`; then an optional query or fragment of printable
 * ASCII. Clients and registries read any other spelling in different ways (a `%00`, a backslash, `//..`, a no-break space
 * before an `@`), so it cannot be said which host or package it names: the caller treats it as off the registries.
 */
function plainRegistryPath(url: string, hosts: readonly string[]): string[] | null {
  if (url.length > MAX_PLAIN_URL) return null;
  const match = /^https:\/\/([a-z.]+)\/([^?#]*)(?:[?#][!-~]*)?$/i.exec(url);
  const host = match?.[1]?.toLowerCase() ?? "";
  if (match === null || !hosts.includes(host)) return null;
  const path = match[2] as string;
  if (!/^(?:[\w.~!*'()@+/-]|%(?:21|2b|2f|40))+$/i.test(path)) return null;
  const segments = decodeURIComponent(path).split("/");
  return segments.some((part) => part === "" || part === "." || part === "..") ? null : segments;
}

/**
 * Whether a manifest's URL is on one of `hosts` (default `ALLOWED_RESOLVE_HOSTS`), spelled plainly (see
 * `plainRegistryPath`): the only URL D05 accepts on a public registry.
 */
export function isPlainRegistryUrl(url: string, hosts: readonly string[] = ALLOWED_RESOLVE_HOSTS): boolean {
  return plainRegistryPath(url, hosts) !== null;
}

/**
 * The URL of a Python requirement without its environment marker, when it is plain (see `isPlainRegistryUrl`) and every
 * tool ends it in the same place; else the text as written. PEP 508 and uv end a URL at a space or tab; pip, in a
 * requirements file, at the first `;` after `name @`, else at `; `.
 */
export function requirementUrl(text: string): string {
  // What follows a `;` with no space after it is in the URL for some of them, so it may not change the path.
  const match = /^([^;\s]+)[ \t]*(?:;[^/\\%]*)?$/.exec(text.split("; ", 1)[0] as string);
  return match !== null && isPlainRegistryUrl(match[1] as string) ? (match[1] as string) : text;
}

/** The archive file names pip and uv install, besides a wheel. */
const SDIST_SUFFIXES = /\.(?:tar(?:\.(?:gz|bz2|xz|lzma|lz|zst))?|tgz|tbz|txz|tlz|zip)$/i;

/** Whether pip installs a file of this name as an archive: a wheel or an sdist. */
export function isArchiveName(file: string): boolean {
  return file.toLowerCase().endsWith(".whl") || SDIST_SUFFIXES.test(file);
}

/**
 * The project a Python distribution's file name is of: for a wheel the part before the first `-` (a wheel writes the `-`
 * of a name as `_`), for an sdist the part before the last `-` that a version (a digit, or `v` and a digit) follows, or
 * before the last `-`. Never a shorter name that also fits: `requests-2-1.0.tar.gz` is of `requests-2`. Null for any
 * other file name.
 */
function projectOfFile(file: string): string | null {
  if (file.toLowerCase().endsWith(".whl")) return file.slice(0, Math.max(0, file.indexOf("-"))) || null;
  const stem = file.replace(SDIST_SUFFIXES, "");
  if (stem === file) return null;
  let at = stem.lastIndexOf("-");
  for (let i = at; i > 0; i = stem.lastIndexOf("-", i - 1)) {
    const next = stem.charCodeAt(/v/i.test(stem[i + 1] ?? "") ? i + 2 : i + 1);
    if (next >= 0x30 && next <= 0x39) {
      at = i;
      break;
    }
  }
  return at <= 0 ? null : stem.slice(0, at);
}

/**
 * The package whose file a manifest's direct URL names on the ecosystem's public registry, or null when the URL is not on
 * it, is not plain (D05 then reports it) or names none. Installing the URL asks that registry for this package, whatever
 * the dependency is called: for npm the start of the path (`/evil/-/evil-1.0.0.tgz`, `/@s/x/-/…`), for PyPI
 * (`files.pythonhosted.org`, and `pypi.org`, which redirects to it) the project of the file name, which PyPI gives every
 * upload.
 */
export function publicUrlPackage(ecosystem: DependencyEcosystem, url: string): string | null {
  const segments = plainRegistryPath(url.trim(), REGISTRY_HOSTS[ecosystem]);
  if (segments === null) return null;
  if (ecosystem === "pypi") return projectOfFile(segments.at(-1) as string);
  const first = segments[0] as string;
  return first.startsWith("@") ? `${first}/${segments[1] ?? ""}` : first;
}

/**
 * The package an npm lockfile's URL installs from a public registry: the one `publicUrlPackage` reads from a plain URL;
 * `undefined` for a URL on a public registry's host that is not spelled plainly, whose package cannot be told (`..`,
 * `%65`, `//` and the like, which a URL parser rewrites to another path); null for a URL off those hosts, or for the
 * registry itself with no path (pnpm's `registry`), which names no package.
 */
export function lockUrlPackage(url: string): string | null | undefined {
  const text = url.trim();
  const host = urlParts(text)?.host;
  if (host === undefined || !REGISTRY_HOSTS.npm.includes(host)) return null;
  const path = (text.slice(text.indexOf("://") + 3).split(/[?#]/, 1)[0] as string).replace(/^[^/\\]*/, "");
  if (/^[/\\]*$/.test(path)) return null;
  return publicUrlPackage("npm", text) ?? undefined;
}

/**
 * The hosts an allowed registry serves its package files from, by registry host, besides the registry host itself:
 * PyPI's simple index (`pypi.org`) links every sdist and wheel to `files.pythonhosted.org`. A lockfile that records a
 * file URL for a package (uv.lock's `sdist` and `wheels`) may point it at these hosts and no other public one.
 */
export const REGISTRY_FILE_HOSTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["pypi.org", ["files.pythonhosted.org"]],
]);

/**
 * The hosts a package resolved from `registryUrl` may download its files from: the registry URL's own host and that
 * registry's file hosts (`REGISTRY_FILE_HOSTS`); empty when the URL names no host. A file URL is judged on these with
 * `isAllowedRegistryUrl`, so it must still be https with no user name, password or port.
 */
export function artifactHosts(registryUrl: string): string[] {
  const host = urlParts(registryUrl.trim())?.host ?? "";
  if (host === "") return [];
  return [host, ...(REGISTRY_FILE_HOSTS.get(host) ?? [])];
}
