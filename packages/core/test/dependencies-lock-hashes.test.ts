import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { run } from "./dependencies-helpers.js";

// D04 compares the integrity of a lockfile entry with the merge base's for the same file: wherever the package is
// installed, when the entry has none any more, and when another algorithm takes the place of the one that was checked.
// D05 judges a yarn range that moves from a public copy of a package to one off the registries.

const OTHER = "the same version has a different integrity hash than at the merge base";
const NONE = "the same version had an integrity hash at the merge base and has none now";
const WEAKER = "the same version has an integrity hash of a weaker algorithm than at the merge base";

/** The findings of a change of one lockfile from `base` to `head`, as `[id, name, detail]`; the report is validated. */
function judged(path: string, base: string, head: string, extra: Partial<CheckInput> = {}) {
  const report = run({
    version: "0.1.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: { text: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n` },
    repoRoot: "/repo",
    threshold: null,
    repoFiles: [path],
    dependencySources: {
      base: { files: [{ path, text: base }], dropped: [] },
      head: { files: [{ path, text: head }], dropped: [] },
    },
    ...extra,
  });
  expect(report.dependencies?.unread).toBeUndefined();
  return (report.dependencies?.signals ?? []).map((s) => [s.id, s.name, s.detail]);
}

type Fields = Record<string, unknown>;
const npm = (packages: Record<string, Fields>) => JSON.stringify({ lockfileVersion: 3, packages });
const foo = (integrity?: string, more: Fields = {}): Fields => ({
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz",
  ...(integrity === undefined ? {} : { integrity }),
  ...more,
});
const TOP = "node_modules/foo";
const BELOW = "node_modules/a/node_modules/foo";

describe("package-lock.json", () => {
  const change = (base: Record<string, Fields>, head: Record<string, Fields>) =>
    judged("package-lock.json", npm(base), npm(head));

  it("compares the hash of a package that is installed at another path", () => {
    expect(change({ [TOP]: foo("sha512-A==") }, { [BELOW]: foo("sha512-B==") })).toEqual([["D04", "foo", OTHER]]);
    expect(change({ [TOP]: foo("sha512-A==") }, { [BELOW]: foo() })).toEqual([["D04", "foo", NONE]]);
    const tree = (path: string, integrity: string) =>
      JSON.stringify({
        lockfileVersion: 1,
        dependencies:
          path === TOP ? { foo: foo(integrity) } : { a: { version: "1.0.0", dependencies: { foo: foo(integrity) } } },
      });
    expect(judged("package-lock.json", tree(TOP, "sha512-A=="), tree(BELOW, "sha512-B=="))).toEqual([
      ["D04", "foo", OTHER],
    ]);
  });

  it("compares a file off the registries by its URL", () => {
    const at = (host: string) => ({ resolved: `https://${host}/foo-1.0.0.tgz?token=${host}` });
    const own = foo("sha512-A==", at("npm.corp.example"));
    const moved = change({ [TOP]: own }, { [BELOW]: foo("sha512-B==", at("npm.corp.example")) });
    expect(moved.filter(([id]) => id === "D04")).toEqual([["D04", "foo", OTHER]]);
    const elsewhere = change({ [TOP]: own }, { [TOP]: own, [BELOW]: foo("sha512-B==", at("npm.other.example")) });
    expect(elsewhere.map(([id]) => id)).toEqual(["D05"]);
  });

  it("must not trigger: the same hash elsewhere, a hash the base had, and what npm leaves out itself", () => {
    expect(change({ [TOP]: foo("sha512-A==") }, { [BELOW]: foo("sha512-A==") })).toEqual([]);
    const two = { [TOP]: foo("sha512-A=="), "node_modules/b/node_modules/foo": foo("sha512-B==") };
    expect(change(two, { [BELOW]: foo("sha512-B==") })).toEqual([]);
    expect(change({ [TOP]: foo("sha512-A==") }, { [TOP]: { version: "1.0.0" } })).toEqual([]);
    expect(change({ [TOP]: foo("sha512-A==") }, { [TOP]: foo("sha512-B==", { version: "1.0.1" }) })).toEqual([]);
    // A copy the base had with no hash shows that this file was not checked there either.
    expect(change({ ...two, [BELOW]: foo() }, { ...two, [BELOW]: foo() })).toEqual([]);
    const git = { version: "1.0.0", resolved: "git+ssh://git@github.com/o/foo.git#abc" };
    expect(change({ [TOP]: { ...git, integrity: "sha512-A==" } }, { [TOP]: git })).toEqual([]);
  });
});

const pnpm = (key: string, integrity: string | null) =>
  `lockfileVersion: '6.0'\n\npackages:\n\n  ${key}:\n    resolution: ${integrity === null ? "{tarball: https://registry.npmjs.org/foo/-/foo-1.0.0.tgz}" : `{integrity: ${integrity}}`}\n    dev: false\n`;

describe("pnpm-lock.yaml", () => {
  const change = (base: [string, string | null], head: [string, string | null]) =>
    judged("pnpm-lock.yaml", pnpm(...base), pnpm(...head));

  it("compares the hash of a package whose key has other peers or another lockfile version's form", () => {
    for (const key of ["/foo@1.0.0(bar@2.0.0)", "/foo@1.0.0", "foo@1.0.0", "/foo/1.0.0_bar@2.0.0"]) {
      expect(change(["/foo@1.0.0(bar@1.0.0)", "sha512-A=="], [key, "sha512-B=="]), key).toEqual([
        ["D04", "foo", OTHER],
      ]);
      expect(change(["/foo@1.0.0(bar@1.0.0)", "sha512-A=="], [key, "sha512-A=="]), key).toEqual([]);
    }
  });

  it("reports a hash that is gone", () => {
    expect(change(["foo@1.0.0", "sha512-A=="], ["foo@1.0.0", null])).toEqual([["D04", "foo", NONE]]);
    expect(change(["foo@1.0.0", null], ["foo@1.0.0", null])).toEqual([]);
  });

  it("reports the hash of a tool's archive that is gone", () => {
    const url = "https://nodejs.org/download/release/v22.0.0/node-v22.0.0-linux-x64.tar.gz";
    const tool = (integrity: string) =>
      `lockfileVersion: '9.0'\n\npackages:\n\n  node@runtime:22.0.0:\n    resolution:\n      type: variations\n      variants:\n        - resolution:\n            archive: tarball\n            bin: bin/node\n${integrity}            type: binary\n            url: ${url}\n          targets:\n            - cpu: x64\n              os: linux\n    version: 22.0.0\n    hasBin: true\n`;
    const line = (hash: string) => `            integrity: sha256-${hash}=\n`;
    expect(judged("pnpm-lock.yaml", tool(line("A")), tool(""))).toEqual([["D04", "node", NONE]]);
    expect(judged("pnpm-lock.yaml", tool(line("A")), tool(line("B")))).toEqual([["D04", "node", OTHER]]);
    expect(judged("pnpm-lock.yaml", tool(line("A")), tool(line("A")))).toEqual([]);
  });

  it("reports a weaker algorithm and another strongest hash, and not a stronger one", () => {
    const swap = (was: string, now: string) => change(["foo@1.0.0", `${was}`], ["foo@1.0.0", `${now}`]);
    for (const now of ["sha1-A=", "md5-A=", "sha384-A=", "foo-A="]) {
      expect(swap("sha512-A==", now), now).toEqual([["D04", "foo", WEAKER]]);
    }
    expect(swap("sha512-A==", "'sha512-B= sha1-A='")).toEqual([["D04", "foo", OTHER]]);
    for (const [was, now] of [
      ["sha1-A=", "sha512-A=="],
      ["sha1-A=", "'sha1-A= sha512-A=='"],
      ["'sha1-A= sha512-A=='", "sha512-A=="],
      ["sha512-A==", "'sha512-A== sha1-B='"],
    ] as const) {
      expect(swap(was, now), `${was} to ${now}`).toEqual([]);
    }
  });
});

const PUBLIC = "https://registry.yarnpkg.com/foo/-/foo-1.0.0.tgz#aa";
const PRIVATE = "https://npm.corp.example/foo/-/foo-1.5.0.tgz#bb";
const classic = (...entries: Array<[string, string, string, string?]>) =>
  `# yarn lockfile v1\n\n\n${entries
    .map(
      ([header, version, resolved, integrity]) =>
        `${header}:\n  version "${version}"\n  resolved "${resolved}"\n${integrity === undefined ? "" : `  integrity ${integrity}\n`}`,
    )
    .join("\n")}`;

describe("yarn.lock", () => {
  const change = (base: string, head: string, extra?: Partial<CheckInput>) => judged("yarn.lock", base, head, extra);
  const URL_OUT = "resolved from a URL outside the allowed registries";
  const both = classic(["foo@^1.0.0", "1.0.0", PUBLIC, "sha512-A=="], ["foo@^1.5.0", "1.5.0", PRIVATE, "sha512-B=="]);

  it("is D05 when a range moves from a public copy to one off the registries", () => {
    const joined = classic(["foo@^1.0.0, foo@^1.5.0", "1.5.0", PRIVATE, "sha512-B=="]);
    expect(change(both, joined)).toEqual([["D05", "foo", URL_OUT]]);
    const layers = { dependencySettings: { allowedHosts: ["npm.corp.example"] } };
    expect(change(both, joined, layers)).toEqual([]);
  });

  it("must not trigger: a range that is new, dropped, or moves to the public copy", () => {
    const own = classic(["foo@^1.5.0", "1.5.0", PRIVATE, "sha512-B=="]);
    expect(change(own, classic(["foo@^1.5.0, foo@^1.5.0-0", "1.5.0", PRIVATE, "sha512-B=="]))).toEqual([]);
    expect(change(classic(["foo@^1.4.0, foo@^1.5.0", "1.5.0", PRIVATE, "sha512-B=="]), own)).toEqual([]);
    expect(change(both, classic(["foo@^1.0.0, foo@^1.5.0", "1.0.0", PUBLIC, "sha512-A=="]))).toEqual([]);
  });

  it("reports a hash that is gone, in berry not for a package of other systems", () => {
    const head = classic(["foo@^1.0.0", "1.0.0", PUBLIC]);
    expect(change(classic(["foo@^1.0.0", "1.0.0", PUBLIC, "sha512-A=="]), head)).toEqual([["D04", "foo", NONE]]);
    const berry = (checksum: string, conditions = "") =>
      `__metadata:\n  version: 8\n  cacheKey: 10c0\n\n"foo@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "foo@npm:1.0.0"\n${checksum}${conditions}  languageName: node\n  linkType: hard\n`;
    expect(change(berry("  checksum: 10c0/aa\n"), berry(""))).toEqual([["D04", "foo", NONE]]);
    expect(change(berry("  checksum: 10c0/aa\n"), berry("  checksum: 11c0/bb\n"))).toEqual([]);
    const conditions = "  conditions: os=darwin\n";
    expect(change(berry("  checksum: 10c0/aa\n", conditions), berry("", conditions))).toEqual([]);
  });
});

describe("a package-lock.json entry whose registry URL names another package", () => {
  const SWAPPED = "the lockfile installs another package than the one the project asks for";
  const at = (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
  const change = (head: Record<string, Fields>) =>
    judged("package-lock.json", npm({ [TOP]: foo("sha512-A==") }), npm(head));

  it("is D04, and an alias that npm writes with the name of its package is not", () => {
    expect(change({ [TOP]: foo("sha512-E==", { version: "1.0.1", resolved: at("evil", "1.0.0") }) })).toEqual([
      ["D04", "foo", SWAPPED],
    ]);
    const alias = { name: "evil", version: "2.0.0", resolved: at("evil", "2.0.0") };
    expect(change({ [TOP]: foo("sha512-E==", alias) })).toEqual([]);
    expect(change({ [TOP]: foo("sha512-A==", { version: "1.0.1", resolved: at("foo", "1.0.1") }) })).toEqual([]);
  });

  it("is D04 for a registry URL spelled so that the package cannot be told, and not for the registry without a path", () => {
    const tarball = "evil/-/evil-1.0.0.tgz";
    for (const path of [`foo/../${tarball}`, `foo/%2e%2e/${tarball}`, "%65vil/-/evil-1.0.0.tgz", `/${tarball}`]) {
      const resolved = `https://registry.npmjs.org/${path}`;
      expect(change({ [TOP]: foo("sha512-E==", { version: "1.0.1", resolved }) }), path).toEqual([
        ["D04", "foo", NOT_PLAIN],
      ]);
    }
    expect(change({ [TOP]: foo("sha512-E==", { version: "1.0.1", resolved: "https://registry.npmjs.org/" }) })).toEqual(
      [],
    );
  });
});

const NOT_PLAIN = "the lockfile downloads it from a registry URL that is not spelled plainly";

describe("a yarn.lock or pnpm-lock.yaml entry whose registry URL names another package", () => {
  const SWAPPED = "the lockfile installs another package than the one the project asks for";
  const EVIL = "https://registry.yarnpkg.com/evil/-/evil-1.0.0.tgz#dd";

  it("is D04 in yarn classic, and not for an entry that only a URL asks for", () => {
    const base = classic(["foo@^1.0.0", "1.0.0", PUBLIC, "sha512-A=="]);
    const yarn = (head: string) => judged("yarn.lock", base, head);
    expect(yarn(classic(["foo@^1.0.0", "1.0.1", EVIL, "sha512-E=="]))).toEqual([["D04", "foo", SWAPPED]]);
    expect(yarn(classic(["foo@^1.0.0", "1.0.1", EVIL.replace("evil/", "foo/../evil/"), "sha512-E=="]))).toEqual([
      ["D04", "foo", NOT_PLAIN],
    ]);
    expect(yarn(classic(["foo@^1.0.0", "1.0.1", PUBLIC.replaceAll("1.0.0", "1.0.1"), "sha512-B=="]))).toEqual([]);
    const byUrl = `"foo@${EVIL.slice(0, -3)}"`;
    expect(yarn(classic(["foo@^1.0.0", "1.0.0", PUBLIC, "sha512-A=="], [byUrl, "1.0.0", EVIL, "sha512-E=="]))).toEqual(
      [],
    );
  });

  it("is D04 in pnpm, and not for the registry a pnpm 5 entry names", () => {
    const lock = (version: string, resolution: string) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      foo:\n        specifier: ^1.0.0\n        version: ${version}\n\npackages:\n\n  foo@${version}:\n    resolution: {${resolution}}\n\nsnapshots:\n\n  foo@${version}: {}\n`;
    const pnpm = (head: string) => judged("pnpm-lock.yaml", lock("1.0.0", "integrity: sha512-A=="), head);
    const evil = "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz";
    expect(pnpm(lock("1.0.1", `integrity: sha512-E==, tarball: ${evil}`))).toEqual([["D04", "foo", SWAPPED]]);
    const own = "https://registry.npmjs.org/foo/-/foo-1.0.1.tgz";
    expect(pnpm(lock("1.0.1", `integrity: sha512-B==, tarball: ${own}`))).toEqual([]);
    expect(pnpm(lock("1.0.1", "integrity: sha512-B==, registry: https://registry.npmjs.org/"))).toEqual([]);
  });
});
