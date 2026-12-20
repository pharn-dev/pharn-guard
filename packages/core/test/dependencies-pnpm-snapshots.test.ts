import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { parsePnpmLock, unquoteScalar } from "../src/dependencies/pnpmLock.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { dependencyCase, run } from "./dependencies-helpers.js";
import { fixture } from "./helpers.js";

// pnpm takes its package list from `snapshots` and lays the `packages` entry of the same package over each one. It writes
// where a package comes from into `packages` only, so a lockfile that says so anywhere else was edited by hand: it is
// unread and fails the check. What the entry's own key says about the source counts as well, and so does the `type` of a
// resolution, which pnpm follows whatever else stands beside it. Real frozen installs against a local server showed which
// of these some pnpm version follows; the others are refused because pnpm never writes them.

const URL_OUT = "resolved from a URL outside the allowed registries";
const FILE_OUT = "resolved from a local file";
const INT = "sha512-AA==";
const OUT = "https://files.example/evil-pkg-1.0.0.tgz";
const RES = `{integrity: ${INT}, tarball: ${OUT}}`;

const lock = (body: string) =>
  `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      evil-pkg:\n        specifier: 1.0.0\n        version: 1.0.0\n\n${body}`;

/**
 * What a change that adds `text` as a pnpm-lock.yaml (or changes `base` to it) gives: the details of its `id` findings,
 * or `unread` when the check fails on it.
 */
function judged(
  text: string,
  { id = "D05", base, allowedHosts }: { id?: "D04" | "D05"; base?: string; allowedHosts?: string[] } = {},
): string[] | "unread" {
  const path = "pnpm-lock.yaml";
  const input: CheckInput = {
    ...dependencyCase("pnpm-snapshots"),
    diff: {
      text:
        base === undefined
          ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`
          : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-x\n+x\n`,
    },
    repoFiles: [path],
    dependencySources: {
      base: { files: base === undefined ? [] : [{ path, text: base }], dropped: [] },
      head: { files: [{ path, text }], dropped: [] },
    },
    ...(allowedHosts === undefined ? {} : { dependencySettings: resolveDependencySettings({ allowedHosts }) }),
  };
  const report = run(input);
  if (report.dependencies?.unread !== undefined) {
    expect(report.dependencies.unread).toEqual([{ path: "pnpm-lock.yaml", reason: "unparsable" }]);
    expect(report.verdict).toBe("fail");
    return "unread";
  }
  return (report.dependencies?.signals ?? []).filter((s) => s.id === id).map((s) => s.detail);
}

describe("pnpm-lock.yaml snapshots (fixtures/dependencies/pnpm-snapshots)", () => {
  const report = run(dependencyCase("pnpm-snapshots"));

  it("must trigger: a source in a snapshot fails the check, and a file key is D05", () => {
    expect(report.dependencies?.unread).toEqual([
      { path: "beside-package/pnpm-lock.yaml", reason: "unparsable" },
      { path: "only-snapshot/pnpm-lock.yaml", reason: "unparsable" },
    ]);
    expect(report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE").map((m) => m.level)).toEqual([
      "error",
    ]);
    const d05 = (report.dependencies?.signals ?? []).filter((s) => s.id === "D05");
    expect(d05.map((s) => [s.path, s.severity, s.name, s.detail])).toEqual([
      ["file-package/pnpm-lock.yaml", "block", "evil-pkg", FILE_OUT],
      ["file-snapshot/pnpm-lock.yaml", "block", "evil-pkg", FILE_OUT],
      ["typed-package/pnpm-lock.yaml", "block", "evil-pkg", FILE_OUT],
    ]);
    expect(report.verdict).toBe("fail");
  });

  it("must not trigger: lockfiles as pnpm writes them", () => {
    // `control`: peer suffixes and a patch hash. `as-written`: a folder name js-yaml writes with a YAML-only escape, a
    // workspace link, Node.js as a dependency, a tarball on the registry and one-line lists and mappings.
    const paths = [...(report.dependencies?.signals ?? []), ...(report.dependencies?.unread ?? [])].map((s) => s.path);
    expect(paths.filter((path) => /^(?:control|as-written)\//.test(path))).toEqual([]);
    const text = fixture("dependencies/pnpm-snapshots/head/as-written/pnpm-lock.yaml.txt");
    expect([...(parsePnpmLock(text)?.importers?.keys() ?? [])]).toEqual(["", "apps/my\u00a0app", "packages/lib"]);
  });
});

describe("pnpm-lock.yaml entries the reader cannot take as written", () => {
  const snapshots = "snapshots:\n\n  evil-pkg@1.0.0: {}\n";
  const entry = `packages:\n\n  evil-pkg@1.0.0:\n    resolution: ${RES}\n\n`;

  it("reads the plain spelling (control)", () => {
    expect(judged(lock(`${entry}${snapshots}`))).toEqual([URL_OUT]);
    expect(judged(lock(`packages:\n\n  evil-pkg@1.0.0:\n    resolution: {integrity: ${INT}}\n\n${snapshots}`))).toEqual(
      [],
    );
  });

  it("is unread when a snapshot holds any part of a package's source", () => {
    for (const body of [
      `snapshots:\n\n  evil-pkg@1.0.0:\n    resolution: ${RES}\n`,
      `snapshots:\n\n  evil-pkg@1.0.0:\n    resolution:\n      integrity: ${INT}\n      tarball: ${OUT}\n`,
      `snapshots:\n\n  evil-pkg@1.0.0:\n    'resolution': {integrity: ${INT}}\n`,
      `snapshots:\n\n  evil-pkg@1.0.0: {resolution: ${RES}}\n`,
      `snapshots: {evil-pkg@1.0.0: {resolution: ${RES}}}\n`,
      `${entry.replace(`, tarball: ${OUT}`, "")}snapshots:\n\n  evil-pkg@1.0.0(a@1.0.0):\n    resolution: ${RES}\n`,
    ]) {
      expect(judged(lock(body)), body).toBe("unread");
    }
    // Also in the env document pnpm 10 and later write first.
    const env = `---\nlockfileVersion: '9.0'\n\nsnapshots:\n\n  evil-pkg@1.0.0:\n    resolution: ${RES}\n\n---\n`;
    expect(judged(`${env}${lock(snapshots)}`)).toBe("unread");
  });

  it("is unread when the packages or one package are a flow mapping inside another", () => {
    expect(judged(lock(`packages: {evil-pkg@1.0.0: {resolution: ${RES}}}\n\n${snapshots}`))).toBe("unread");
    expect(judged(lock(`packages: evil\n\n${snapshots}`))).toBe("unread");
    expect(judged(lock(`packages:\n\n  evil-pkg@1.0.0: evil\n\n${snapshots}`))).toBe("unread");
    expect(judged(lock("packages: {}\n\nsnapshots: {}\n"))).toEqual([]);
  });

  it("decodes the escapes of a quoted key as js-yaml does, and is unread when one is no YAML escape", () => {
    const hidden: Array<[string, string]> = [
      ["packages:", `"pack\\x61ges":`],
      ["resolution:", `"\\x72esolution":`],
      ["resolution:", `"\\u0072esolution":`],
      ["resolution:", `"\\U00000072esolution":`],
      ["evil-pkg@1.0.0:", `"\\x65vil-pkg@1.0.0":`],
    ];
    for (const [plain, escaped] of hidden) {
      const text = entry.replace(plain, escaped);
      expect(text).not.toBe(entry);
      expect(judged(lock(`${text}${snapshots}`)), escaped).toEqual([URL_OUT]);
    }
    for (const key of [`"\\qresolution":`, `"resolution\\xZZ":`, `"resolution\\UFFFFFFFF":`]) {
      expect(judged(lock(`${entry.replace("resolution:", key)}${snapshots}`)), key).toBe("unread");
    }
    // Every one-letter escape of YAML, the three by code, and what js-yaml writes for characters it does not print.
    expect(unquoteScalar(`"\\0\\a\\b\\t\\n\\v\\f\\r\\e\\ \\"\\/\\\\\\N\\_\\L\\P"`)).toBe(
      '\0\x07\b\t\n\v\f\r\x1b "/\\\x85\xa0\u2028\u2029',
    );
    expect(unquoteScalar(`"\\x7F\\uFEFF\\U0001F600\\uD83D\\uDE00"`)).toBe("\x7f\ufeff\u{1f600}\u{1f600}");
    // Not one: kept as written.
    expect(unquoteScalar(`"a\\qb\\x41"`)).toBe("a\\qb\\x41");
  });

  it("is unread when a field has a key only js-yaml finds", () => {
    const field = (text: string) => `packages:\n\n  evil-pkg@1.0.0:\n${text}\n${snapshots}`;
    const flow = `{tarball: ${OUT},"integrity":"${INT}"}`;
    const under = `{integrity: ${INT}, tarball: ${OUT}}`;
    for (const body of [
      // A bracket or a comma after a colon ends a plain key in a one-line mapping.
      `packages:\n\n  evil-pkg@1.0.0: {resolution:${flow}}\n\n${snapshots}`,
      `packages:\n\n  evil-pkg@1.0.0: {a: b, resolution:${flow}}\n\n${snapshots}`,
      `packages:\n\n  evil-pkg@1.0.0: {<<:{"resolution":${flow}}}\n\n${snapshots}`,
      `packages:\n\n  evil-pkg@1.0.0: {cpu:[x64], resolution: ${under}}\n\n${snapshots}`,
      `packages:\n\n  evil-pkg@1.0.0: {cpu:,"a": b}\n\n${snapshots}`,
      `snapshots:\n\n  evil-pkg@1.0.0: {resolution:${flow}}\n`,
      // A list as a key is its one item, and pnpm writes `? key` only for a key over 1024 characters.
      field(`    ? - resolution\n    : ${under}\n`),
      field(`    ? -${" ".repeat(1100)}resolution\n    : ${under}\n`),
      field(`    ? resolution\n    : ${under}\n`),
      field(`    ? resolution # ${"c".repeat(1100)}\n    : ${under}\n`),
      field(`    resolution:\n      integrity: ${INT}\n      ? - tarball\n      : ${OUT}\n`),
      `? - packages\n:\n  evil-pkg@1.0.0:\n    resolution: ${under}\n\n${snapshots}`,
      `snapshots:\n\n  evil-pkg@1.0.0:\n    ? - resolution\n    : ${under}\n`,
      // A merge key or a prototype, however it is quoted.
      field(`    __proto__:\n      resolution: ${under}\n`),
      field(`    "__proto__":\n      resolution: ${under}\n`),
      field(`    '__proto__':\n      resolution: ${under}\n`),
      field(`    "\\x5f_proto__":\n      resolution: ${under}\n`),
      field(`    "<<":\n      resolution: ${under}\n`),
      field(`    resolution: {integrity: ${INT}, __proto__: {}}\n`),
      `snapshots:\n\n  __proto__:\n    evil-pkg@1.0.0:\n      resolution: ${under}\n`,
      // A section or an entry that is a list or nothing.
      `packages:\n  - evil-pkg@1.0.0:\n      resolution: ${under}\n\n${snapshots}`,
      `packages:\n\n  evil-pkg@1.0.0:\n    - resolution: ${under}\n\n${snapshots}`,
      `packages:\n\n${snapshots}`,
    ]) {
      expect(judged(lock(body)), body.slice(0, 200)).toBe("unread");
    }
    // A colon inside a plain value is not one of these, nor is a quoted key right before its value.
    const plain = `packages:\n\n  evil-pkg@1.0.0: {"integrity":"x", engines: a:b, os: "{c:}"}\n\n${snapshots}`;
    expect(judged(lock(plain))).toEqual([]);
  });

  const REGISTRY = "https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz";
  const typed = (resolution: string, key = "evil-pkg@1.0.0") =>
    lock(`packages:\n\n  ${key}:\n    resolution: ${resolution}\n\nsnapshots:\n\n  ${key}: {}\n`);

  it("judges a resolution by its type, whatever tarball stands beside it", () => {
    const git = `{type: git, repo: 'https://files.example/evil.git', commit: abc, tarball: '${REGISTRY}'}`;
    expect(judged(typed(git))).toEqual(["resolved from a git repository"]);
    expect(judged(typed(`{type: directory, directory: vendor/evil, tarball: '${REGISTRY}'}`))).toEqual([FILE_OUT]);
    const binary = (url: string) => `{type: binary, archive: tarball, bin: x, url: '${url}', integrity: ${INT}}`;
    expect(judged(typed(binary(OUT)))).toEqual([URL_OUT]);
    expect(judged(typed(binary(REGISTRY)))).toEqual([]);
    // Types pnpm does not write for a package: a list of archives, pnpm 10's own names of its fetchers, anything else.
    for (const type of ["variations", "localTarball", "remoteTarball", "gitHostedTarball", "other"]) {
      expect(judged(typed(`{type: ${type}, tarball: '${REGISTRY}'}`)), type).toBe("unread");
    }
    // A tool's key alone makes no source right: dependencies-pnpm-sources.test.ts has the archives pnpm writes.
    expect(judged(typed("{type: variations}", "node@runtime:24.6.0"))).toBe("unread");
    expect(judged(typed(binary(OUT), "node@runtime:24.6.0"))).toEqual([
      "resolved from a tool archive URL outside the allowed registries",
    ]);
    // What a custom fetcher installs is not judged (docs/LIMITS.md).
    expect(judged(typed("{type: 'custom:cdn', path: x}"))).toEqual([]);
  });

  it("judges the registry a resolution names (pnpm 7 and older ask it)", () => {
    const old = (registry: string) =>
      `lockfileVersion: 5.4\n\nspecifiers:\n  evil-pkg: 1.0.0\n\ndependencies:\n  evil-pkg: 1.0.0\n\npackages:\n\n  /evil-pkg/1.0.0:\n    resolution: {integrity: ${INT}, registry: ${registry}}\n    dev: false\n`;
    expect(judged(old("https://files.example/"))).toEqual([URL_OUT]);
    expect(judged(old("https://files.example/"), { allowedHosts: ["files.example"] })).toEqual([]);
    expect(judged(old("https://registry.npmjs.org/"))).toEqual([]);
  });

  it("judges a file key before a tarball on an allowed host", () => {
    const key = "evil-pkg@file:vendor/a.tgz";
    expect(judged(typed(`{integrity: ${INT}, tarball: '${REGISTRY}'}`, key))).toEqual([FILE_OUT]);
    const private_ = typed(`{integrity: ${INT}, tarball: '${OUT}'}`, key);
    expect(judged(private_, { allowedHosts: ["files.example"] })).toEqual([FILE_OUT]);
    // A parenthesis in the name does not cut the path off.
    expect(judged(typed(`{integrity: ${INT}}`, `'@a(b/evil@file:vendor/a.tgz'`))).toEqual([FILE_OUT]);
    // A peer from a file is a source of its own, not of the package that has it.
    const peer = `packages:\n\n  a@1.0.0:\n    resolution: {integrity: ${INT}}\n\nsnapshots:\n\n  a@1.0.0(b@file:vendor/b): {}\n`;
    expect(judged(lock(peer))).toEqual([]);
    // The same key with its directory or tarball moved is a new source.
    const at = (resolution: string) => typed(resolution, "evil-pkg@file:vendor/a");
    const moved = at("{type: directory, directory: vendor/b}");
    expect(judged(moved, { base: at("{type: directory, directory: vendor/a}") })).toEqual([FILE_OUT]);
    expect(judged(moved, { base: moved })).toEqual([]);
    expect(judged(at(`{tarball: '${OUT}'}`), { base: at(`{tarball: '${REGISTRY}'}`) })).toEqual([FILE_OUT]);
  });

  it("compares an integrity however it is written, and is unread when it or the version says something else", () => {
    const SAME = "the same version has a different integrity hash than at the merge base";
    const registry = (integrity: string) =>
      `packages:\n\n  evil-pkg@1.0.0:\n    resolution: {integrity: ${integrity}}\n`;
    const d04 = (body: string) => judged(lock(body), { id: "D04", base: lock(`${registry(INT)}\n${snapshots}`) });
    expect(d04(`${registry("sha512-BB==")}\n${snapshots}`)).toEqual([SAME]);
    expect(d04(`${registry(`"sha\\x35\\x31\\x32-BB=="`)}\n${snapshots}`)).toEqual([SAME]);
    expect(d04(`${registry(`"sha\\x35\\x31\\x32-AA=="`)}\n${snapshots}`)).toEqual([]);
    expect(d04(`${registry("[sha512-BB==]")}\n${snapshots}`)).toBe("unread");
    expect(d04(`${registry("sha512-BB==")}    version: 6.6.6\n\n${snapshots}`)).toBe("unread");
    expect(d04(`${registry("sha512-BB==")}\nsnapshots:\n\n  evil-pkg@1.0.0:\n    version: 6.6.6\n`)).toBe("unread");
    // The field as pnpm writes it: beside a key with no registry version, or the same version.
    const url = "evil-pkg@https://registry.npmjs.org/evil-pkg/-/evil-pkg-1.0.0.tgz";
    for (const [key, version] of [
      [url, "1.0.0"],
      ["evil-pkg@1.0.0", "1.0.0"],
      ["/evil-pkg/1.0.0_react@17.0.2", "1.0.0"],
      ["npm.corp.example/evil-pkg/1.0.0_react@17.0.2", "1.0.0"],
    ]) {
      const body = `packages:\n\n  ${key}:\n    resolution: {integrity: ${INT}}\n    version: ${version}\n`;
      expect(judged(lock(body)), key).toEqual([]);
    }
  });

  it("is unread in a lockfile version it does not know", () => {
    const at = (version: string) => judged(lock(snapshots).replace("'9.0'", version));
    for (const version of ["5.4", "5.4-inlineSpecifiers", "'6.0'", "'6.1'", "'9.0'", "9"]) {
      expect(at(version), version).toEqual([]);
    }
    for (const version of ["'13.0'", "13", "'50.0'", "'4.0'", '"\\u0031\\x33.0"', "''"]) {
      expect(at(version), version).toBe("unread");
    }
    expect(judged(`---\nlockfileVersion: '13.0'\n\n---\n${lock(snapshots)}`)).toBe("unread");
  });

  it("judges a file key by its path, and a key it cannot match to a package as an entry of its own", () => {
    for (const key of [
      "evil-pkg@file:vendor/a.tgz",
      "evil-pkg@file:vendor/a",
      "file:vendor/a.tgz",
      "/evil-pkg@file:a.tgz",
    ]) {
      expect(judged(lock(`packages:\n\n  ${key}:\n    resolution: {integrity: ${INT}}\n`)), key).toEqual([FILE_OUT]);
      expect(judged(lock(`snapshots:\n\n  ${key}: {}\n`)), key).toEqual([FILE_OUT]);
    }
    const entries = (body: string) => parsePnpmLock(lock(body))?.entries.map((e) => [e.key, e.name, e.source.kind]);
    expect(entries(snapshots)).toEqual([["evil-pkg@1.0.0", "evil-pkg", "registry"]]);
    // One package with several peer sets is one entry; a suffix with nested or unbalanced parentheses ends where pnpm ends it.
    const plain = `packages:\n\n  a@1.0.0:\n    resolution: {integrity: ${INT}}\n\nsnapshots:\n\n`;
    expect(
      entries(`${plain}  a@1.0.0(b@1.0.0(c@1.0.0)): {}\n\n  a@1.0.0(patch_hash=x)(b@1.0.0): {}\n\n  a@1.0.0: {}\n`),
    ).toEqual([["a@1.0.0", "a", "registry"]]);
    expect(entries(`${plain}  a@file:x(y)z: {}\n`)?.[1]).toEqual(["a@file:x(y)z", "a", "file"]);
  });
});
