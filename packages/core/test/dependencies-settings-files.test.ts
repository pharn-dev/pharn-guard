import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { selectDependencyPaths } from "../src/dependencies/paths.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseWorkspaceExtensions, parseYarnCatalogs } from "../src/dependencies/settingsFiles.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { run } from "./dependencies-helpers.js";
import { measureGrowth, threadCpuMs } from "./growth.js";

// The dependencies a settings file declares: yarn's catalogs in a `.yarnrc.yml`, and `packageExtensions` in a
// `pnpm-workspace.yaml`. They are D05 and looked up like those of a package.json, and never D04 by themselves.

type Files = Record<string, string>;

/** The check of a change from `base` to `head`, given the files the paths of the change select, as the adapters do. */
function change(base: Files, head: Files, layers: DependencySettingsLayers = {}): CheckInput {
  const text = [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((path) => base[path] !== head[path])
    .map(
      (path) =>
        `diff --git a/${path} b/${path}\n${path in base ? "" : "new file mode 100644\n"}--- ${path in base ? `a/${path}` : "/dev/null"}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`,
    )
    .join("");
  const repoFiles = Object.keys(head);
  const wanted = selectDependencyPaths(parseUnifiedDiff(text), repoFiles);
  const side = (files: Files, paths: readonly string[]) => ({
    files: paths.flatMap((path) => (files[path] === undefined ? [] : [{ path, text: files[path] }])),
    dropped: [],
  });
  return {
    version: "0.1.0",
    coverage: { missingFile: "coverage/lcov.info" },
    diff: { text },
    repoRoot: "/repo",
    threshold: null,
    repoFiles,
    dependencySettings: layers,
    dependencySources: {
      base: side(base, wanted.base),
      head: side(head, [...wanted.head, ...(wanted.beside ?? [])]),
    },
  };
}
const findings = (input: CheckInput) =>
  (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.path, s.line, s.name ?? null, s.detail]);
const unread = (input: CheckInput) => run(input).dependencies?.unread;
const names = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  )?.planned.map(({ name }) => name);
const manifest = (members: Record<string, unknown>) => JSON.stringify({ name: "demo", version: "1.0.0", ...members });

const berry = (...entries: Array<[header: string, resolution: string]>) =>
  `__metadata:\n  version: 8\n  cacheKey: 10c0\n\n${entries
    .map(
      ([header, resolution]) =>
        `"${header}":\n  version: 1.0.0\n  resolution: "${resolution}"\n  checksum: 10c0/aa\n  languageName: node\n  linkType: hard\n`,
    )
    .join("\n")}`;

describe("yarn catalogs", () => {
  const RC = ".yarnrc.yml";
  const uses = { "package.json": manifest({ dependencies: { foo: "catalog:" } }) };
  const was = { ...uses, [RC]: "catalog:\n  foo: ^1.0.0\n", "yarn.lock": berry(["foo@npm:^1.0.0", "foo@npm:1.0.0"]) };
  const now = (catalogs: string, ...entries: Array<[string, string]>) => ({
    ...uses,
    [RC]: catalogs,
    "yarn.lock": berry(...entries),
  });

  it("looks up the package a changed entry newly installs, and nothing for a version change", () => {
    const alias = now("catalog:\n  foo: npm:evil@^1.0.0\n", ["foo@npm:evil@^1.0.0", "evil@npm:1.0.0"]);
    expect(names(change(was, alias))).toEqual(["evil"]);
    expect(findings(change(was, alias))).toEqual([]);
    expect(names(change(was, now("catalog:\n  foo: ^2.0.0\n", ["foo@npm:^2.0.0", "foo@npm:2.0.0"])))).toEqual([]);
    const named = now("catalog:\n  foo: ^1.0.0\ncatalogs:\n  next:\n    foo: npm:evil@^1.0.0\n    '@s/x': ^1.0.0\n", [
      "foo@npm:^1.0.0",
      "foo@npm:1.0.0",
    ]);
    // An entry nobody uses changes no yarn.lock, which is then not read: its name is not sent.
    expect(names(change(was, named))).toEqual([]);
    expect(names(change(was, { ...named, "yarn.lock": `${named["yarn.lock"]}\n` }))).toEqual(["evil"]);
  });

  it("is D05 for a source off the registries and for a value yarn fills in, at the entry's line", () => {
    const entry: [string, string] = ["foo@npm:^1.0.0", "foo@npm:1.0.0"];
    const git = now("catalog:\n  foo: ^1.0.0\n  bar: github:o/bar\n", entry);
    expect(findings(change(was, git))).toEqual([["D05", RC, 3, "bar", "declared from a git repository"]]);
    const variable = ["npm:$", "{NAME:-evil}@^1.0.0"].join("");
    expect(
      findings(change(was, now(`catalog:\n  foo: "${variable}"\n`, entry))).map(([id, , line]) => [id, line]),
    ).toEqual([["D05", 2]]);
    const host = now("catalog:\n  foo: https://npm.corp.example/foo.tgz\n", entry);
    expect(findings(change(was, host))).toHaveLength(1);
    expect(findings(change(was, host, { allowedHosts: ["npm.corp.example"] }))).toEqual([]);
    expect(findings(change(git, { ...git, "yarn.lock": `${git["yarn.lock"]}\n` }))).toEqual([]);
  });

  it("is no D04: the lockfile records the range the entry stands for", () => {
    const before = { ...was, "package.json": manifest({ dependencies: { foo: "^1.0.0" } }), [RC]: "nodeLinker: pnp\n" };
    const lock = `${was["yarn.lock"]}\n`;
    expect(findings(change(before, { ...was, "yarn.lock": lock }))).toEqual([]);
    const named = {
      "package.json": manifest({ dependencies: { foo: "catalog:next" } }),
      [RC]: "catalogs:\n  next:\n    foo: ^1.0.0\n",
    };
    expect(findings(change(before, { ...named, "yarn.lock": lock }))).toEqual([]);
  });

  it("stays D04 where no catalog has the entry, or the lockfile has another range", () => {
    const before = { ...was, "package.json": manifest({}) };
    const lock = `${was["yarn.lock"]}\n`;
    const drift = "the lockfile yarn.lock does not record this dependency as declared";
    for (const rc of ["nodeLinker: pnp\n", "catalog:\n  bar: ^1.0.0\n", "catalog:\n  foo: ^3.0.0\n"]) {
      const found = findings(change(before, { ...uses, [RC]: rc, "yarn.lock": lock }));
      expect(found, rc).toContainEqual(["D04", "package.json", 1, "foo", drift]);
    }
    // A settings file of another directory does not count.
    const elsewhere = { ...uses, "yarn.lock": lock, "other/.yarnrc.yml": "catalog:\n  foo: ^1.0.0\n" };
    expect(findings(change(before, elsewhere)).map(([id]) => id)).toEqual(["D04"]);
  });

  it("names a settings file whose catalogs cannot be read, and only such a one", () => {
    const odd = "catalog: &a\n  foo: npm:evil@^1.0.0\n";
    expect(unread(change(was, { ...was, [RC]: odd }))).toEqual([{ path: RC, reason: "unparsable" }]);
    expect(run(change(was, { ...was, [RC]: odd })).verdict).toBe("fail");
    const other = { ...was, [RC]: "npmScopes: &a\n  foo: bar\n" };
    expect(run(change({ ...other, [RC]: "" }, other)).dependencies).toBeUndefined();
  });

  it("reads the forms a catalog can have", () => {
    const read = (text: string) => parseYarnCatalogs(text)?.deps.map((dep) => [dep.key, dep.spec]) ?? null;
    expect(read('catalog: {foo: ^1}\ncatalogs: {}\n"nodeLinker": pnp\n')).toEqual([["\u0000foo", "^1"]]);
    expect(read('"c\\x61talog":\n  foo: ^1\n')).toEqual([["\u0000foo", "^1"]]);
    expect(read("catalog:\n")).toEqual([]);
    expect(read("# a catalog\nnodeLinker: pnp\n")).toEqual([]);
    expect(read("nodeLinker: &a pnp\n")).toEqual([]);
    for (const text of [
      "catalog: text\n",
      "catalog:\n  - foo\n",
      "catalog:\n  foo:\n    a: b\n",
      "catalogs:\n  a: b\n",
    ]) {
      expect(read(text), text).toBeNull();
    }
  });
});

describe("packageExtensions in a pnpm-workspace.yaml", () => {
  const WORKSPACE = "pnpm-workspace.yaml";
  const lock = (sum: string) =>
    `lockfileVersion: '9.0'\n\npackageExtensionsChecksum: ${sum}\n\nimporters:\n\n  .: {}\n`;
  const extending = (spec: string, section = "dependencies") =>
    `packages: []\npackageExtensions:\n  bar@1:\n    ${section}:\n      fresh: ${spec}\n`;
  const before = { "package.json": manifest({}), [WORKSPACE]: "packages: []\n", "pnpm-lock.yaml": lock("a") };
  const after = (spec: string, section?: string) => ({
    ...before,
    [WORKSPACE]: extending(spec, section),
    "pnpm-lock.yaml": lock("b"),
  });

  it("is looked up, and D05 off the registries, like those of a package.json", () => {
    expect(names(change(before, after("^1.0.0")))).toEqual(["fresh"]);
    expect(names(change(before, after("npm:evil@^1.0.0", "optionalDependencies")))).toEqual(["evil"]);
    expect(findings(change(before, after("^1.0.0")))).toEqual([]);
    expect(findings(change(before, after("github:o/fresh")))).toEqual([
      ["D05", WORKSPACE, 5, "fresh", "declared from a git repository in pnpm.packageExtensions"],
    ]);
    const was = after("github:o/fresh");
    expect(findings(change(was, { ...was, [WORKSPACE]: `${was[WORKSPACE]}# a comment\n` }))).toEqual([]);
  });

  it("gives nothing when the setting moves here from the package.json", () => {
    const extension = { bar: undefined, "bar@1": { dependencies: { fresh: "github:o/fresh" } } };
    const inManifest = { ...before, "package.json": manifest({ pnpm: { packageExtensions: extension } }) };
    const moved = { ...inManifest, "package.json": manifest({}), [WORKSPACE]: extending("github:o/fresh") };
    expect(findings(change(inManifest, moved))).toEqual([]);
    expect(names(change(inManifest, moved))).toEqual([]);
    const other = { ...moved, [WORKSPACE]: extending("github:o/evil") };
    expect(findings(change(inManifest, other)).map(([id]) => id)).toEqual(["D05"]);
  });

  it("is not looked up while the lockfile beside it did not change", () => {
    expect(names(change(before, { ...after("^1.0.0"), "pnpm-lock.yaml": lock("a") }))).toEqual([]);
  });

  it("is unread when it cannot be read, and not checked when it holds no extension", () => {
    const odd = { ...before, [WORKSPACE]: "packageExtensions: &a\n  bar:\n    dependencies:\n      fresh: ^1\n" };
    expect(unread(change(before, odd))).toEqual([{ path: WORKSPACE, reason: "unparsable" }]);
    const plain = { ...before, [WORKSPACE]: "packages: &a\n  - x/*\n" };
    expect(run(change(before, plain)).dependencies).toBeUndefined();
    expect(parseWorkspaceExtensions("packageExtensions:\n  bar: text\n")).toBeNull();
    expect(parseWorkspaceExtensions("packageExtensions:\n  bar:\n    dependencies: [a]\n")).toBeNull();
    expect(parseWorkspaceExtensions("packageExtensions: {}\n")?.deps).toEqual([]);
  });
});

describe("the readers of settings files", () => {
  it("take time linear in the file", async () => {
    const lines = (size: number, indent: string) =>
      Array.from({ length: Math.ceil(size / 20) }, (_, i) => `${indent}p${i}: npm:q${i}@^1\n`).join("");
    const shapes: Array<[(size: number) => string, (text: string) => unknown]> = [
      [(size) => `catalog:\n${lines(size, "  ")}`, parseYarnCatalogs],
      [
        (size) => `catalogs:\n${Array.from({ length: size / 20 }, (_, i) => `  c${i}:\n    a: ^1\n`).join("")}`,
        parseYarnCatalogs,
      ],
      [(size) => `packageExtensions:\n  a:\n    dependencies:\n${lines(size, "      ")}`, parseWorkspaceExtensions],
    ];
    for (const [make, read] of shapes) {
      const small = make(25_000);
      const large = make(100_000);
      expect(read(small)).not.toBeNull();
      expect(read(large)).not.toBeNull();
      const start = threadCpuMs();
      const growth = await measureGrowth(
        () => read(small),
        () => read(large),
      );
      expect(growth.ratio, growth.detail).toBeLessThan(8);
      expect(threadCpuMs() - start).toBeLessThan(15_000);
    }
  });

  // The timeout is a hang ceiling, not a measure, as in the other growth tests: the clock is this thread's CPU time, and
  // a loaded host (coverage, all test files) waits longer in wall time for the same CPU time.
  it("take no more time with more settings files beside the dependencies that move into catalogs", {
    timeout: 300_000,
  }, async () => {
    // Each settings file is weighed against the moves of its own entries, not against every move of the change.
    const make = (rcs: number) => {
      const moves = 20_000;
      const range = Object.fromEntries(Array.from({ length: moves }, (_, i) => [`p${i}`, "^1.0.0"]));
      const catalog = Object.fromEntries(Array.from({ length: moves }, (_, i) => [`p${i}`, "catalog:"]));
      const lock = berry(["p0@npm:^1.0.0", "p0@npm:1.0.0"]);
      const base = { "package.json": manifest({ dependencies: range }), "yarn.lock": lock };
      const head: Files = { "package.json": manifest({ dependencies: catalog }), "yarn.lock": `${lock}\n` };
      for (let i = 0; i < rcs; i++) head[`packages/m${i}/.yarnrc.yml`] = `catalog:\n  p${i}: ^1.0.0\n`;
      return change(base, head);
    };
    const small = make(6);
    const large = make(96);
    const start = threadCpuMs();
    const growth = await measureGrowth(
      () => names(small),
      () => names(large),
    );
    expect(growth.ratio, growth.detail).toBeLessThan(1.8);
    expect(threadCpuMs() - start).toBeLessThan(15_000);
  });
});

describe("what the second review found in the settings files", () => {
  const RC = ".yarnrc.yml";
  it("sends no catalog name while the yarn.lock it governs is not read", () => {
    const lock = berry([
      "corp-ui@npm:^1.0.0",
      "corp-ui@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.example%2Fc.tgz",
    ]);
    const base = { "package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" } }), "yarn.lock": lock };
    const head = { ...base, [RC]: "catalog:\n  corp-ui: ^1.0.0\n  fresh: ^1.0.0\n" };
    expect(names(change(base, head))).toEqual([]);
    expect(names(change(base, { ...head, "yarn.lock": `${lock}\n` }))).toEqual(["fresh"]);
    // yarn reads a `.yarnrc.yml` in a workspace below the lockfile when it runs there.
    const member = { ...base, "packages/a/.yarnrc.yml": "catalog:\n  corp-ui: ^1.0.0\n" };
    expect(names(change(base, member))).toEqual([]);
    // A dependency that moves into a catalog, with the yarn.lock updated, is not sent while that lockfile resolves it
    // off the registries.
    const catalogLock = berry([
      "corp-ui@catalog:",
      "corp-ui@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.example%2Fc.tgz",
    ]);
    const moved = {
      "package.json": manifest({ dependencies: { "corp-ui": "catalog:" } }),
      [RC]: "catalog:\n  corp-ui: ^1.0.0\n",
      "yarn.lock": catalogLock,
    };
    expect(names(change(base, moved))).toEqual([]);
  });

  it("does not look up a package that moves onto yarn's catalog when the lock still shows a public range entry", () => {
    const lockBase = berry([
      "corp-ui@npm:^1.0.0",
      "corp-ui@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.example%2Fc.tgz",
    ]);
    const lockHeadText = berry(
      ["corp-ui@catalog:", "corp-ui@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.corp.example%2Fc.tgz"],
      ["corp-ui@npm:^1.0.0", "corp-ui@npm:1.0.0"],
    );
    const base = { "package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" } }), "yarn.lock": lockBase };
    const moved = {
      "package.json": manifest({ dependencies: { "corp-ui": "catalog:" } }),
      [RC]: "catalog:\n  corp-ui: ^1.0.0\n",
      "yarn.lock": lockHeadText,
    };
    expect(names(change(base, moved))).toEqual([]);
  });

  it("sends no name a package.json declared when the dependency moves into yarn's catalog with the yarn.lock updated", () => {
    // A registry set in `.yarnrc.yml` with the usual tarball paths leaves no URL in the yarn.lock: only the move shows
    // that the package was there.
    const plain = (...headers: string[]) => berry(...headers.map((h): [string, string] => [h, "corp-ui@npm:1.0.0"]));
    const base = {
      "package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" } }),
      "yarn.lock": plain("corp-ui@npm:^1.0.0"),
    };
    const moved = (entries: string, spec = "catalog:") => ({
      "package.json": manifest({ dependencies: { "corp-ui": spec } }),
      [RC]: entries,
      "yarn.lock": plain("corp-ui@catalog:", "corp-ui@npm:^1.0.0"),
    });
    expect(names(change(base, moved("catalog:\n  corp-ui: ^1.0.0\n")))).toEqual([]);
    expect(names(change(base, moved("catalog:\n  corp-ui: ^1.2.0\n")))).toEqual([]);
    expect(names(change(base, moved("catalogs:\n  ui:\n    corp-ui: ^1.0.0\n", "catalog:ui")))).toEqual([]);
    // In a workspace below the settings file too.
    const member = {
      "packages/a/package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" } }),
      "yarn.lock": plain("corp-ui@npm:^1.0.0"),
    };
    const memberMoved = {
      "packages/a/package.json": manifest({ dependencies: { "corp-ui": "catalog:" } }),
      [RC]: "catalog:\n  corp-ui: ^1.0.0\n",
      "yarn.lock": plain("corp-ui@catalog:"),
    };
    expect(names(change(member, memberMoved))).toEqual([]);
  });

  it("still looks up what a catalog entry newly brings in beside a dependency that moves into it", () => {
    const plain = (...headers: string[]) => berry(...headers.map((h): [string, string] => [h, "corp-ui@npm:1.0.0"]));
    const base = {
      "package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" } }),
      "yarn.lock": plain("corp-ui@npm:^1.0.0"),
    };
    const moved = (entries: string, deps: Record<string, string> = { "corp-ui": "catalog:" }) => ({
      "package.json": manifest({ dependencies: deps }),
      [RC]: entries,
      "yarn.lock": plain("corp-ui@catalog:"),
    });
    // A new entry no package.json declared before.
    expect(names(change(base, moved("catalog:\n  corp-ui: ^1.0.0\n  fresh: ^1.0.0\n")))).toEqual(["fresh"]);
    // The package an alias entry newly installs.
    expect(names(change(base, moved("catalog:\n  corp-ui: npm:evil@^1.0.0\n")))).toEqual(["evil"]);
    // An entry whose name the package.json does not move onto the catalog.
    const kept = moved("catalog:\n  corp-ui: ^1.0.0\n", { "corp-ui": "^1.0.0" });
    expect(names(change(base, kept))).toEqual(["corp-ui"]);
    // A dependency that was a git source, not a range, may be private: its catalog entry is new.
    const git = { ...base, "package.json": manifest({ dependencies: { "corp-ui": "github:corp/ui" } }) };
    expect(names(change(git, moved("catalog:\n  corp-ui: ^1.0.0\n")))).toEqual([]);
  });

  it("is still D05 when a dependency moves into a catalog entry off the registries that others now take", () => {
    const d05 = (input: CheckInput) =>
      findings(input)
        .filter(([id, path]) => id === "D05" && path === RC)
        .map(([, , , name]) => name);
    const plain = (...headers: string[]) => berry(...headers.map((h): [string, string] => [h, "corp-ui@npm:1.0.0"]));
    const git = "github:corp/ui#v1";
    const entry = `catalog:\n  corp-ui: ${git}\n`;
    const workspaces = (a: Record<string, unknown>, b: Record<string, unknown>, more: Files = {}) => ({
      "packages/a/package.json": manifest(a),
      "packages/b/package.json": manifest(b),
      ...more,
    });
    const moved = { dependencies: { "corp-ui": "catalog:" } };
    // Two workspaces moved, one from the git source and one from a registry range.
    const base = workspaces(
      { dependencies: { "corp-ui": git } },
      { dependencies: { "corp-ui": "^1.0.0" } },
      { "yarn.lock": plain("corp-ui@npm:^1.0.0") },
    );
    const head = workspaces(moved, moved, { [RC]: entry, "yarn.lock": plain("corp-ui@catalog:") });
    expect(d05(change(base, head))).toEqual(["corp-ui"]);
    // The other workspace takes the entry as a new dependency.
    const fresh = workspaces({ dependencies: { "corp-ui": git } }, {}, { "yarn.lock": plain("corp-ui@npm:^1.0.0") });
    expect(d05(change(fresh, head))).toEqual(["corp-ui"]);
    // Another section of the same package.json moved from a registry range.
    const sections = {
      "package.json": manifest({ dependencies: { "corp-ui": "^1.0.0" }, devDependencies: { "corp-ui": git } }),
      "yarn.lock": plain("corp-ui@npm:^1.0.0"),
    };
    const both = {
      "package.json": manifest({ dependencies: { "corp-ui": "catalog:" }, devDependencies: { "corp-ui": "catalog:" } }),
      [RC]: entry,
      "yarn.lock": plain("corp-ui@catalog:"),
    };
    expect(d05(change(sections, both))).toEqual(["corp-ui"]);
    // A local path, which yarn may read from another directory once it is in the catalog.
    const local = workspaces(
      { dependencies: { "corp-ui": "file:../shared" } },
      {},
      { "yarn.lock": plain("corp-ui@npm:^1.0.0") },
    );
    const localHead = workspaces(moved, moved, {
      [RC]: "catalog:\n  corp-ui: file:../shared\n",
      "yarn.lock": plain("corp-ui@catalog:"),
    });
    expect(d05(change(local, localHead))).toEqual(["corp-ui"]);
  });

  it("passes over the options of a catalog plugin, which no catalog of yarn holds", () => {
    const read = (text: string) => parseYarnCatalogs(text)?.deps.map((dep) => dep.key) ?? null;
    expect(read("catalogs:\n  options:\n    default: [stable]\n  stable:\n    foo: ^1\n")).toEqual(["stable\u0000foo"]);
    expect(read("catalogs:\n  stable:\n    foo: ^1\n    bar: [x]\n")).toBeNull();
  });
});
