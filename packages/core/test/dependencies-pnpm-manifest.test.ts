import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { selectDependencyPaths } from "../src/dependencies/paths.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { run } from "./dependencies-helpers.js";

// Where a pnpm-lock.yaml and a package.json say different things: an override pnpm wrote in place of a declared range,
// another package under a declared name, a lockfile put beside a member of a workspace, a registry both a scope and a
// prefix name, `gh:` specs, and the order of the lookups. What pnpm writes and installs for the first two was checked
// with pnpm 10.32.1.

type Files = Record<string, string>;
const diffOf = (base: Files, head: Files) =>
  [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((path) => base[path] !== head[path])
    .map(
      (path) =>
        `diff --git a/${path} b/${path}\n${path in base ? "" : "new file mode 100644\n"}--- ${path in base ? `a/${path}` : "/dev/null"}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n`,
    )
    .join("");

/** The check of a change from `base` to `head`, given the files the paths of the change select, as the adapters do. */
function change(base: Files, head: Files, layers: DependencySettingsLayers = {}): CheckInput {
  const text = diffOf(base, head);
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
  (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.path, s.name ?? null, s.detail]);
const unread = (input: CheckInput) => run(input).dependencies?.unread;
const plan = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  );

const manifest = (dependencies: Record<string, string>, more: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "demo", version: "1.0.0", dependencies, ...more }, null, 2);
type Importers = Record<string, Record<string, [specifier: string, version: string]>>;
function lock(importers: Importers, { overrides = {}, packages = "" }: { overrides?: Files; packages?: string } = {}) {
  const applied = Object.entries(overrides).map(([selector, spec]) => `  ${selector}: ${spec}\n`);
  const listed = Object.entries(importers).map(([dir, deps]) => {
    const lines = Object.entries(deps).map(
      ([name, [specifier, version]]) =>
        `      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n`,
    );
    return `  ${dir}:${lines.length === 0 ? " {}\n" : `\n    dependencies:\n${lines.join("")}`}`;
  });
  return `lockfileVersion: '9.0'\n\n${applied.length === 0 ? "" : `overrides:\n${applied.join("")}\n`}importers:\n\n${listed.join("\n")}${packages}`;
}
const NOT_RECORDED = "the lockfile pnpm-lock.yaml does not record this dependency as declared";

describe("an override on a direct dependency", () => {
  const adding = (name: string, recorded: Record<string, [string, string]>, overrides: Files) =>
    findings(
      change(
        { "package.json": manifest({}), "pnpm-lock.yaml": lock({ ".": {} }) },
        {
          "package.json": manifest({ [name]: "^1.0.0" }),
          "pnpm-lock.yaml": lock({ ".": recorded }, { overrides }),
        },
      ),
    );

  it("must not trigger: the importer records the override's value, or nothing for one that removes it", () => {
    expect(adding("foo", { foo: ["2.0.0", "2.0.0"] }, { foo: "2.0.0" })).toEqual([]);
    expect(adding("foo", { foo: ["2.0.0", "2.0.0"] }, { foo: "3.0.0", "foo@^1": "2.0.0" })).toEqual([]);
    expect(adding("foo", {}, { foo: "'-'" })).toEqual([]);
  });

  // pnpm 10 replaces `ms` of the project named `demo` for `demo>ms`, and writes the override's value in its importer; for
  // `root>ms` it does not, unless the project is named `root`, and it refuses `.>ms`.
  it("must not trigger: an override that names the project itself as the parent", () => {
    const ms = { ms: ["2.0.0", "2.0.0"] as [string, string] };
    expect(adding("ms", ms, { "demo>ms": "2.0.0" })).toEqual([]);
    expect(adding("ms", ms, { "demo@^1.0.0>ms": "2.0.0" })).toEqual([]);
    expect(adding("ms", ms, { "demo@1.0.0>ms@^1": "2.0.0" })).toEqual([]);
  });

  it("must trigger: an override whose parent is not the project, or not this version of it", () => {
    const drift = [["D04", "package.json", "ms", NOT_RECORDED]];
    const ms = { ms: ["2.0.0", "2.0.0"] as [string, string] };
    expect(adding("ms", ms, { "root>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { ".>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "other>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "demo@^2.0.0>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "x>demo>ms": "2.0.0" })).toEqual(drift);
    // A parent with the name of the package it replaces is another package, not the project.
    expect(adding("ms", ms, { "ms@^1>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "ms>ms": "2.0.0" })).toEqual(drift);
    // pnpm reads a `>` after a space or `|` as part of a range, so these name no parent.
    expect(adding("ms", ms, { "demo@1.0.0 >ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "demo@^1.0.0 >ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "demo@>=1.0.0 >ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "demo@1.0.0||>ms": "2.0.0" })).toEqual(drift);
    expect(adding("ms", ms, { "demo>ms": "2.0.1" })).toEqual(drift);
  });

  it("must trigger: an override for the project named in it, in the importer of another project", () => {
    const member = JSON.stringify({ name: "member", version: "1.0.0", dependencies: {} });
    const base = {
      "package.json": manifest({}),
      "packages/a/package.json": member,
      "pnpm-lock.yaml": lock({ ".": {}, "packages/a": {} }),
    };
    const head = (recorded: Importers) => ({
      "package.json": manifest({ ms: "^1.0.0" }),
      "packages/a/package.json": member,
      "pnpm-lock.yaml": lock(recorded, { overrides: { "member>ms": "2.0.0" } }),
    });
    expect(findings(change(base, head({ ".": { ms: ["2.0.0", "2.0.0"] }, "packages/a": {} })))).toEqual([
      ["D04", "package.json", "ms", NOT_RECORDED],
    ]);
  });

  it("must trigger: a value no override of the dependency has", () => {
    const drift = [["D04", "package.json", "foo", NOT_RECORDED]];
    expect(adding("foo", { foo: ["2.0.0", "2.0.0"] }, {})).toEqual(drift);
    expect(adding("foo", { foo: ["2.0.0", "2.0.0"] }, { foo: "2.0.1" })).toEqual(drift);
    expect(adding("foo", { foo: ["2.0.0", "2.0.0"] }, { bar: "2.0.0", "other>foo": "2.0.0", foobar: "2.0.0" })).toEqual(
      drift,
    );
    expect(adding("foo", {}, { foo: "2.0.0" })).toEqual(drift);
  });
});

describe("another package under a declared name", () => {
  const SWAPPED = "the lockfile installs another package than the one the project asks for";
  const changed = (was: [string, string], now: [string, string]) =>
    findings(
      change(
        { "package.json": manifest({ foo: was[0] }), "pnpm-lock.yaml": lock({ ".": { foo: was } }) },
        { "package.json": manifest({ foo: now[0] }), "pnpm-lock.yaml": lock({ ".": { foo: now } }) },
      ),
    );

  it("must trigger: a range or tag that the lockfile resolves to a package of another name", () => {
    const swapped = [["D04", "pnpm-lock.yaml", "foo", SWAPPED]];
    for (const now of [
      "evil@1.0.0",
      "/evil@1.0.0",
      "/evil/1.0.0_x@1.0.0",
      "evil@1.0.0(react@19.0.0)",
      "'@s/evil@1.0.0'",
    ]) {
      expect(changed(["^1.0.0", "1.0.0"], ["^1.0.0", now]), now).toEqual(swapped);
    }
    expect(changed(["latest", "1.0.0"], ["latest", "evil@1.0.0"])).toEqual(swapped);
    expect(changed(["npm:foo@^1.0.0", "1.0.0"], ["npm:foo@^1.0.0", "evil@1.0.0"])).toEqual(swapped);
    expect(changed(["npm:bar@^1.0.0", "bar@1.0.0"], ["npm:bar@^1.0.0", "evil@1.0.0"])).toEqual(swapped);
  });

  it("must not trigger: its own package in any form, an alias, or a swap the base had", () => {
    for (const now of ["2.0.0", "1.0.0(react@19.0.0)", "1.0.0(patch_hash=aa)", "1.0.0_react@19.0.0", "foo@gh:1.0.0"]) {
      expect(changed(["^1.0.0", "1.0.0"], ["^1.0.0", now]), now).toEqual([]);
    }
    expect(changed(["^1.0.0", "1.0.0"], ["npm:evil@^1.0.0", "evil@1.0.0"])).toEqual([]);
    expect(changed(["^1.0.0", "evil@1.0.0"], ["^1.0.0", "evil@1.0.1"])).toEqual([]);
  });
});

describe("a lockfile put beside a member of a workspace", () => {
  const root = { "package.json": manifest({}), "pnpm-lock.yaml": lock({ ".": {}, "packages/app": {} }) };
  const app = "packages/app/package.json";
  const own = "packages/app/pnpm-lock.yaml";
  const path = "workspace:../../hidden/evil";
  const planted = lock({ ".": { evil: [path, "link:../../hidden/evil"] }, "../../hidden/evil": {} });
  const UNCHANGED = "dependencies changed but the lockfile pnpm-lock.yaml did not";

  it("takes nothing from the one that lists the member", () => {
    const base = { ...root, [app]: manifest({}) };
    const drift = [["D04", app, null, UNCHANGED]];
    expect(findings(change(base, { ...base, [app]: manifest({ evil: path }) }))).toEqual(drift);
    expect(findings(change(base, { ...base, [app]: manifest({ evil: path }), [own]: planted }))).toEqual(drift);
    const npm = { [app]: manifest({ evil: "^1.0.0" }), "packages/app/package-lock.json": '{"packages":{}}' };
    expect(findings(change(base, { ...base, ...npm }))).toContainEqual(drift[0]);
  });

  it("does not answer for a `workspace:` path of a project the one above does not list", () => {
    const head = { ...root, "packages/new/package.json": manifest({ evil: path }) };
    const local = [["D05", "packages/new/package.json", "evil", "declared from a local file"]];
    expect(findings(change(root, head))).toEqual(local);
    expect(findings(change(root, { ...head, "packages/new/pnpm-lock.yaml": planted }))).toEqual(local);
  });

  it("must not trigger: a new project of its own, and a member that had its own lockfile", () => {
    const alone = (version: string) => ({
      "tools/x/package.json": manifest({ foo: version }),
      "tools/x/pnpm-lock.yaml": lock({ ".": { foo: [version, "1.0.0"] } }),
    });
    expect(findings(change(root, { ...root, ...alone("^1.0.0") }))).toEqual([]);
    const member = (version: string) => ({
      [app]: manifest({ foo: version }),
      [own]: lock({ ".": { foo: [version, "1.0.0"] } }),
    });
    expect(findings(change({ ...root, ...member("^1.0.0") }, { ...root, ...member("~1.0.0") }))).toEqual([]);
  });
});

describe("a package of two registries", () => {
  it("makes the lockfile unread, as pnpm writes no such key", () => {
    const base = { "pnpm-lock.yaml": lock({ ".": {} }) };
    const withKey = (key: string, section = "packages") => ({
      "pnpm-lock.yaml": lock({ ".": {} }, { packages: `\n${section}:\n\n  '${key}': {}\n` }),
    });
    for (const key of ["@jsr/a__b@npmjs:1.0.0", "/@jsr/a__b@npmjs:1.0.0", "@jsr/a__b@gh:1.0.0"]) {
      const expected = [{ path: "pnpm-lock.yaml", reason: "unparsable" }];
      expect(unread(change(base, withKey(key))), key).toEqual(expected);
      expect(unread(change(base, withKey(key, "snapshots"))), key).toEqual(expected);
    }
    for (const key of ["@jsr/a__b@1.0.0", "@jsr/a__b@https://npm.jsr.io/x.tgz", "@s/jsr@npmjs:1.0.0"]) {
      expect(unread(change(base, withKey(key))), key).toBeUndefined();
    }
  });
});

describe("a gh: spec", () => {
  const added = (spec: string, layers?: DependencySettingsLayers) =>
    findings(change({ "package.json": manifest({}) }, { "package.json": manifest({ "@acme/x": spec }) }, layers));
  const allowed = { allowedHosts: ["npm.pkg.github.com"] };
  const URL_OUT = [["D05", "package.json", "@acme/x", "declared from a URL outside the allowed registries"]];

  it("is judged by the host of GitHub Packages, and its name is not looked up", () => {
    for (const spec of ["gh:^1.0.0", "gh:@acme/y@^1.0.0", "gh:y@1.0.0", "gh:latest"]) {
      expect(added(spec), spec).toEqual(URL_OUT);
      expect(added(spec, { allowedHosts: ["npm.corp.example"] }), spec).toEqual(URL_OUT);
      expect(added(spec, allowed), spec).toEqual([]);
    }
    const input = change({ "package.json": manifest({}) }, { "package.json": manifest({ x: "gh:y@^1.0.0" }) });
    expect(plan(input)?.planned).toEqual([]);
  });

  it("stays D05 in any other form, whatever host is allowed", () => {
    for (const spec of ["gh:acme/x", "gh:acme/x#main", "gh:x@https://evil.example/x.tgz", "gh://acme/x"]) {
      expect(added(spec, allowed), spec).toEqual(URL_OUT);
    }
  });
});

describe("the limit on lookups", () => {
  it("is filled by what manifests declare first, and the plan stays in name order", () => {
    const overrides = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`x${i}`, `npm:aa${100 + i}@1.0.0`]));
    const recorded = { zz: ["^1.0.0", "1.0.0"], both: ["'catalog:'", "aa159@1.0.0"] } satisfies Importers[string];
    const input = change(
      { "package.json": manifest({}), "pnpm-lock.yaml": lock({ ".": {} }) },
      {
        "package.json": manifest({ zz: "^1.0.0", both: "catalog:", aa158: "^1.0.0" }),
        "pnpm-lock.yaml": lock({ ".": { ...recorded, aa158: ["^1.0.0", "1.0.0"] } }, { overrides }),
      },
    );
    const planned = plan(input);
    const names = planned?.planned.map(({ name }) => name) ?? [];
    expect(names).toEqual([...names].sort());
    expect([names.length, planned?.overCap]).toEqual([50, 12]);
    // 60 names only the lockfile shows; one of them is declared as well.
    expect(names.filter((name) => !name.startsWith("aa") || name === "aa158")).toEqual(["aa158", "both", "zz"]);
  });
});

describe("packages of one registry with no archive of their own", () => {
  const entries = (list: Array<[string, string]>, resolution: (integrity: string) => string) =>
    list.map(([key, integrity]) => `\n  '${key}':\n    resolution: ${resolution(integrity)}\n`).join("");
  const pnpmLock = (version: string, list: Array<[string, string]>, resolution: (integrity: string) => string) =>
    `lockfileVersion: '${version}'\n\npackages:\n${entries(list, resolution)}`;
  const own = (integrity: string) => `{integrity: ${integrity}}`;
  const named = (integrity: string) => `{integrity: ${integrity}, registry: https://npm.corp.example/}`;

  it("compare a hash only with the same package and version, as a registry gives each its own", () => {
    const layers = { allowedHosts: ["npm.jsr.io", "npm.corp.example"] };
    const was: Array<[string, string]> = [["@jsr/std__path@1.0.0", "sha512-A=="]];
    const cases: Array<[string, Array<[string, string]>, Array<[string, string]>, (i: string) => string]> = [
      ["9.0", was, [["@jsr/std__path@1.0.1", "sha512-B=="]], own],
      ["9.0", was, [...was, ["@jsr/std__fs@1.0.0", "sha512-C=="]], own],
      [
        "5.4",
        [["/foo/1.0.0", "sha512-A=="]],
        [
          ["/foo/1.0.1", "sha512-B=="],
          ["/bar/1.0.0", "sha512-C=="],
        ],
        named,
      ],
    ];
    for (const [version, before, after, resolution] of cases) {
      const input = change(
        { "pnpm-lock.yaml": pnpmLock(version, before, resolution) },
        { "pnpm-lock.yaml": pnpmLock(version, after, resolution) },
        layers,
      );
      expect(findings(input), JSON.stringify(after)).toEqual([]);
    }
    const swapped = change(
      { "pnpm-lock.yaml": pnpmLock("9.0", was, own) },
      { "pnpm-lock.yaml": pnpmLock("9.0", [["@jsr/std__path@1.0.0", "sha512-B=="]], own) },
      layers,
    );
    expect(findings(swapped).map(([id]) => id)).toEqual(["D04"]);
  });
});
