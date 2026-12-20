import type { LockArtifact } from "./types.js";

/** A package key of a tool pnpm downloads itself instead of asking a registry, by the scheme of its version. */
const TOOL_KEY = /^(?:@[^/@]+\/)?[^/@]+@(?:runtime|tool|aqua|gh-release|crate):/;

/** Whether a package key is of a tool pnpm downloads itself, such as Node.js (`node@runtime:24.0.0`). */
export function isToolKey(key: string): boolean {
  return TOOL_KEY.test(key);
}

/**
 * Where pnpm finds the archives of the runtimes it knows, by package name and exact version: `node` on nodejs.org, and its
 * musl builds on unofficial-builds.nodejs.org; `deno` and `bun` in the releases of their own repositories. The part
 * between `start` and the suffix names the platform.
 */
const RUNTIMES: Readonly<Record<string, (version: string) => Array<{ start: string; end: string[] }>>> = {
  node: (version) => [
    ...["release", "rc", "nightly", "test", "v8-canary"].map((channel) => ({
      start: `https://nodejs.org/download/${channel}/v${version}/node-v${version}-`,
      end: [".tar.gz", ".zip"],
    })),
    {
      start: `https://unofficial-builds.nodejs.org/download/release/v${version}/node-v${version}-`,
      end: ["-musl.tar.gz"],
    },
  ],
  deno: (version) => [{ start: `https://github.com/denoland/deno/releases/download/v${version}/deno-`, end: [".zip"] }],
  bun: (version) => [{ start: `https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-`, end: [".zip"] }],
};

/** A runtime's key. The version is plain semver, so it cannot climb out of a release path, and no longer than a real one. */
const RUNTIME_KEY = /^(node|deno|bun)@(?:runtime|tool):(\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[\dA-Za-z.-]{1,100})?)$/;

/**
 * The archive of a tool as D05 judges it: allowed only when the package is a runtime pnpm knows and the URL is the one
 * pnpm writes for that name and version. Any other name, version or URL is off the registries, so the key alone makes no
 * package a tool.
 */
export function toolArchive(key: string, url: string, line: number): LockArtifact {
  const [, name, version] = RUNTIME_KEY.exec(key) ?? [];
  const places = name === undefined || version === undefined ? [] : (RUNTIMES[name]?.(version) ?? []);
  const allowed = places.some(({ start, end }) => {
    const suffix = end.find((text) => url.endsWith(text));
    return suffix !== undefined && url.startsWith(start) && /^[\w-]+$/.test(url.slice(start.length, -suffix.length));
  });
  return { kind: "archive", url, allowed, line };
}

/**
 * Whether a manifest asks pnpm for a runtime it knows by its name: `"node": "runtime:24"`, or `tool:`, which pnpm 12 reads
 * the same way. The selector is a range, a version or a tag, for `node` after a release channel (`nightly/25`): anything
 * that could name a place (another `:` or `/`, an `@`, a `#`) is no such request.
 */
export function isRuntimeSpec(name: string, spec: string): boolean {
  return /^(?:node|deno|bun)$/.test(name) && RUNTIME_SPEC.test(spec);
}

const RUNTIME_SPEC = /^(?:runtime|tool):(?:(?:release|rc|nightly|test|v8-canary)\/)?[^:/@#]*$/;

/** The registry a `crate` comes from: not one the run allows unless its host is on the allowed list. */
export const CRATES_URL = "https://crates.io/";
