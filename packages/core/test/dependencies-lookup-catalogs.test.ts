import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import type { DependencyLookupResult } from "../src/dependencies/lookup.js";
import { catalogTarget } from "../src/dependencies/pnpmCatalogs.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";
import { measureGrowth, threadCpuMs } from "./growth.js";

// What pnpm installs where a package.json does not say it: a `catalog:` dependency, whose real spec is in
// pnpm-workspace.yaml, an override that file holds, and the dependencies `pnpm.packageExtensions` gives other packages.
// The lockfile shows the first two. The fixtures have the shape pnpm 10.32.1 writes.

const HOST = "npm.corp.example";
const WITH_HOST: DependencySettingsLayers = { input: "lookup", allowedHosts: [HOST] };
const NO_HOST: DependencySettingsLayers = { input: "lookup" };
const REGISTRY = "https://registry.npmjs.org";

const plan = (input: CheckInput, layers = NO_HOST) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings(layers),
  );
const names = (input: CheckInput, layers?: DependencySettingsLayers) => plan(input, layers)?.planned.map((p) => p.name);

/**
 * The findings of a run whose registry knows none of the planned packages, schema-validated: a D01 as `D01 path key`, with
 * the key on the line it points at, which asks for the package; a D04 and D05 as `id path name`.
 */
function findings(input: CheckInput, layers = NO_HOST, outcome: DependencyLookupResult["outcome"] = "not-found") {
  const results = (plan(input, layers)?.planned ?? []).map((planned) => ({ ...planned, outcome }));
  const { dependencies } = run({
    ...input,
    dependencySettings: layers,
    dependencyLookups: { headTime: Date.UTC(2026, 10, 8), results },
  });
  expect(dependencies?.unread).toBeUndefined();
  const head = input.dependencySources?.head;
  const texts = new Map(head !== undefined && "files" in head ? head.files.map((f) => [f.path, f.text]) : []);
  const keyAt = (path: string, line: number | null) =>
    texts
      .get(path)
      ?.split("\n")
      [(line ?? 0) - 1]?.trim()
      .replace(/^"?([^":]+)"?:.*$/, "$1");
  return (dependencies?.signals ?? []).map(
    (s) => `${s.id} ${s.path} ${s.id === "D01" ? keyAt(s.path, s.line) : s.name}`,
  );
}

type Side = Record<string, string>;
/** A change of the files whose text differs between the sides; a file only HEAD has is added. */
function change(base: Side, head: Side): CheckInput {
  const touched = Object.keys(head).filter((path) => base[path] !== head[path]);
  const files = (side: Side) => ({
    files: Object.entries(side).map(([path, text]) => ({ path, text })),
    dropped: [],
  });
  return {
    ...dependencyCase("lookups-pnpm-catalog/catalog-only"),
    diff: {
      text: touched
        .sort()
        .map(
          (p) =>
            `diff --git a/${p} b/${p}\n--- ${p in base ? `a/${p}` : "/dev/null"}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`,
        )
        .join(""),
    },
    repoFiles: Object.keys(head),
    dependencySources: { base: files(base), head: files(head) },
  };
}

/** A pnpm-lock.yaml with one importer's dependencies (specifier and version), its overrides and its packages' keys. */
function lock(
  deps: Record<string, [string, string]>,
  { dir = ".", overrides = {}, packages = "" }: { dir?: string; overrides?: Side; packages?: string } = {},
): string {
  const lines = Object.entries(deps).map(
    ([name, [specifier, version]]) => `      ${name}:\n        specifier: ${specifier}\n        version: ${version}\n`,
  );
  const applied = Object.entries(overrides).map(([selector, spec]) => `  ${selector}: ${spec}\n`);
  return [
    "lockfileVersion: '9.0'\n\n",
    ...(applied.length === 0 ? [] : ["overrides:\n", ...applied, "\n"]),
    `importers:\n\n  ${dir}:${lines.length === 0 ? " {}\n" : `\n    dependencies:\n${lines.join("")}`}`,
    ...(packages === "" ? [] : [`\npackages:\n${packages}`]),
  ].join("");
}
const CATALOG = "'catalog:'";
const manifest = (members: Record<string, unknown>) =>
  JSON.stringify({ name: "demo", version: "1.0.0", ...members }, null, 2);
const KEY = manifest({ dependencies: { key: "catalog:" } });
/** A change of the catalog entry of `key` alone: the package.json stays, and the lockfile shows the new version. */
const entry = (from: string, to: string, packages = "") =>
  change(
    { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, from] }) },
    { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, to] }, { packages }) },
  );

describe("a catalog: dependency", () => {
  it("is looked up by the package its changed catalog entry installs, once, at the lockfile's line", () => {
    const input = dependencyCase("lookups-pnpm-catalog/catalog-only");
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(names(input, layers)).toEqual(["fresh-alias", "fresh-url"]);
      // Two projects use the entry of chalk.
      expect(findings(input, layers)).toEqual(["D01 pnpm-lock.yaml chalk", "D01 pnpm-lock.yaml kleur"]);
    }
    expect(names(input, { input: "auto" })).toEqual([]);
    expect(names(input, { input: "never" })).toEqual([]);
  });

  it("is looked up at its own line when the package.json changes, beside its own name", () => {
    const input = dependencyCase("lookups-pnpm-catalog/manifest");
    const added = ["fresh-alias", "fresh-extension", "fresh-local", "fresh-override", "fresh-own"];
    for (const layers of [WITH_HOST, NO_HOST]) {
      // `chalk` and `ms` were there: only their targets are new. The scoped target of `corp-scoped` is never sent.
      expect(names(input, layers)).toEqual(["corp-local", "corp-scoped", ...added]);
      // Two findings for `corp-local`: the registry knows neither it nor its target, and each names one of them.
      const keys = ["chalk", "corp-hidden", "corp-local", "corp-local", "corp-scoped", "fresh-own", "ms"];
      expect(findings(input, layers).sort()).toEqual(keys.map((key) => `D01 package.json ${key}`));
    }
  });

  it("causes no lookup and no finding for a version change of the same package", () => {
    for (const name of ["catalog-only-bump", "manifest-bump"]) {
      const input = dependencyCase(`lookups-pnpm-catalog/${name}`);
      expect(plan(input), name).toEqual({ planned: [], overCap: 0 });
      expect(findings(input), name).toEqual([]);
    }
  });

  it("is compared by what the lockfile installs at the merge base and at HEAD", () => {
    const cases: Array<[string, string, string[]]> = [
      ["1.0.0", "evil@1.0.0", ["evil"]],
      ["chalk@1.0.0", "evil@1.0.0(react@19.0.0)", ["evil"]],
      // pnpm 11, for a project whose own registry is another one.
      ["1.0.0", "evil@npmjs:1.0.0", ["evil"]],
      ["chalk@1.0.0", "chalk@npmjs:2.0.0", []],
      ["1.0.0", "evil@gh:1.0.0", []],
      ["link:packages/key", "evil@1.0.0", ["evil"]],
      ["chalk@1.0.0", "chalk@2.0.0(react@19.0.0)", []],
      ["1.0.0", "2.0.0(react@19.0.0)", []],
      ["1.0.0", "'@corp/key@1.0.0'", []],
      // The entry goes back to the dependency's own name, which may be private.
      ["chalk@1.0.0", "1.0.0", []],
      ["1.0.0", "link:packages/key", []],
    ];
    for (const [from, to, expected] of cases) {
      // The directory a link names is a project of the lockfile in a real one; its D05 is not what is tested here.
      expect(names(entry(from, to)), `${from} -> ${to}`).toEqual(expected);
    }
  });

  it("is as new in the package.json as the base makes it, whatever the old lockfile showed", () => {
    const own = (spec: string, version: string) =>
      change(
        { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, "chalk@1.0.0"] }) },
        { "package.json": manifest({ dependencies: { key: spec } }), "pnpm-lock.yaml": lock({ key: [spec, version] }) },
      );
    expect(names(own("npm:chalk@^2.0.0", "chalk@2.0.0"))).toEqual(["chalk"]);
    expect(names(own("npm:evil@^1.0.0", "evil@1.0.0"))).toEqual(["evil"]);
    expect(names(own("^1.0.0", "1.0.0"))).toEqual([]);
    // What the lockfile adds is compared with what it showed: the same package under another catalog is not new.
    const named = change(
      { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, "chalk@1.0.0"] }) },
      {
        "package.json": manifest({ dependencies: { key: "catalog:next" } }),
        "pnpm-lock.yaml": lock({ key: ["catalog:next", "chalk@2.0.0"] }),
      },
    );
    expect(names(named)).toEqual([]);
  });

  it("is looked up when a lockfile planted beside the manifest would govern it instead", () => {
    const app = "packages/app/package.json";
    const input = change(
      { [app]: manifest({ dependencies: { key: "^1.0.0" } }), "pnpm-lock.yaml": lock({ key: ["^1.0.0", "1.0.0"] }) },
      {
        [app]: KEY,
        "packages/app/package-lock.json": '{"lockfileVersion":3,"packages":{"":{"dependencies":{"key":"catalog:"}}}}',
        "pnpm-lock.yaml": lock({ key: [CATALOG, "evil@1.0.0"] }, { dir: "packages/app" }),
      },
    );
    expect(names(input)).toEqual(["evil"]);
  });

  it("keeps both packages of a name listed under two sections", () => {
    const two = (version: string) =>
      `${lock({ key: [CATALOG, "1.0.0"] })}    devDependencies:\n      key:\n        specifier: ${CATALOG}\n        version: ${version}\n`;
    const input = change(
      { "package.json": KEY, "pnpm-lock.yaml": two("1.0.0") },
      { "package.json": KEY, "pnpm-lock.yaml": two("evil@1.0.0") },
    );
    expect(names(input)).toEqual(["evil"]);
    const both = two("second@1.0.0").replace("version: 1.0.0", "version: first@1.0.0");
    expect(names(change({ "pnpm-lock.yaml": two("1.0.0") }, { "pnpm-lock.yaml": both }))).toEqual(["first", "second"]);
  });

  it("sends no name that may be private", () => {
    // pnpm's workspace: alias named the package before, and the lockfile shows no public registry URL for it.
    const moved = (was: string, version: string) =>
      change(
        {
          "package.json": manifest({ dependencies: { key: was } }),
          "pnpm-lock.yaml": lock({ key: [was, "link:bar"] }),
        },
        { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, version] }) },
      );
    expect(names(moved("workspace:corp-bar@*", "corp-bar@1.0.0"))).toEqual([]);
    expect(names(moved("workspace:*", "1.0.0"))).toEqual([]);
    expect(names(moved("workspace:*", "evil@1.0.0")), "control").toEqual(["evil"]);
    // The entry took the package from a git repository before, so it may be private too.
    const tarball = "https://codeload.github.com/corp/bar/tar.gz/7249f8c5d4825550f70bc1ea98652639933d3bbd";
    expect(names(entry(`corp-bar@${tarball}`, "corp-bar@1.0.0"))).toEqual([]);
    expect(names(entry(`corp-bar@${tarball}`, "evil@1.0.0")), "control").toEqual(["evil"]);
    // The lockfile resolves the target from the private host.
    const privately = (host: string) =>
      entry(
        "1.0.0",
        "corp-bar@1.0.0",
        `\n  corp-bar@1.0.0:\n    resolution: {integrity: sha512-AA==, tarball: ${host}/corp-bar/-/corp-bar-1.0.0.tgz}\n`,
      );
    expect(names(privately(`https://${HOST}`), WITH_HOST)).toEqual([]);
    expect(names(privately(REGISTRY), WITH_HOST), "control").toEqual(["corp-bar"]);
  });

  it("is D05 by the lockfile's entry when its catalog entry is off the registries", () => {
    const from = (version: string, tarball: string, layers = NO_HOST) =>
      findings(
        entry(
          "1.0.0",
          version,
          `\n  ${version}:\n    resolution: {integrity: sha512-AA==, tarball: ${tarball}}\n    version: 1.0.0\n`,
        ),
        layers,
      );
    const git = "https://codeload.github.com/corp/evil/tar.gz/7249f8c5d4825550f70bc1ea98652639933d3bbd";
    expect(from(`evil@${git}`, git)).toEqual(["D05 pnpm-lock.yaml evil"]);
    const jsr = "https://npm.jsr.io/~/11/@jsr/std__path/1.0.0.tgz";
    expect(from(`evil@${jsr}`, jsr)).toEqual(["D05 pnpm-lock.yaml evil"]);
    const corp = `https://${HOST}/evil/-/evil-1.0.0.tgz`;
    expect(from(`evil@${corp}`, corp)).toEqual(["D05 pnpm-lock.yaml evil"]);
    expect(from(`evil@${corp}`, corp, WITH_HOST)).toEqual([]);
    // On a public host, but not spelled plainly: D05 in a package.json, so here as well.
    const odd = `${REGISTRY}/x/../evil/-/evil-1.0.0.tgz`;
    expect(from(`evil@${odd}`, odd)).toEqual(["D05 pnpm-lock.yaml key"]);
    const plain = `${REGISTRY}/evil/-/evil-1.0.0.tgz`;
    expect(from(`evil@${plain}`, plain)).toEqual(["D01 pnpm-lock.yaml key"]);
  });

  it("reads each version an importer can record", () => {
    const read = (version: string | null) => {
      const target = catalogTarget("key", version, 1);
      return target === null || target === "unread" ? target : target.spec;
    };
    const cases: Array<[string | null, string | null]> = [
      ["1.0.0", null],
      ["1.0.0-beta.1+build(evil@2.0.0)", null],
      ["key@1.0.0", null],
      ["/key@1.0.0", null],
      ["key@npmjs:1.0.0", null],
      ["key@corp:1.0.0", null],
      // A registry only the settings name may be a private one.
      ["evil@corp:1.0.0", null],
      ["evil@gh:1.0.0", null],
      ["link:../key", null],
      ["runtime:24.0.0", "runtime:24.0.0"],
      ["evil@1.0.0-beta.1", "npm:evil@1.0.0-beta.1"],
      ["evil@1.0.0(react@19.0.0)(@s/x@1.0.0)", "npm:evil@1.0.0"],
      ["/evil@1.0.0(react@19.0.0)", "npm:evil@1.0.0"],
      ["@s/evil@1.0.0", "npm:@s/evil@1.0.0"],
      ["evil@npmjs:1.0.0(react@19.0.0)", "npm:evil@1.0.0"],
      ["@s/evil@npmjs:1.0.0", "npm:@s/evil@1.0.0"],
      ["evil@https://x.example/@s/e.tgz", "npm:evil@https://x.example/@s/e.tgz"],
      ["@s/evil@git+https://x.example/e.git#main", "npm:@s/evil@git+https://x.example/e.git#main"],
      ["https://x.example/@s/e.tgz", "https://x.example/@s/e.tgz"],
    ];
    for (const [version, expected] of cases) expect(read(version), String(version)).toBe(expected);
    for (const version of [
      null,
      "",
      "evil",
      "evil@^1.0.0",
      "evil@1.0",
      "1.0.0@evil",
      "evil@evil@1.0.0",
      "_evil@1.0.0",
    ]) {
      expect(read(version), String(version)).toBe("unread");
    }
  });
});

describe("the own name of a catalog: dependency", () => {
  const APP = "packages/app/package.json";
  const deps = (names: string[]) =>
    manifest({ dependencies: Object.fromEntries(names.map((name) => [name, "catalog:"])) });
  /** An importer that lists `chalk` and, when given, `evil` with this version. */
  const importer = (dir: string, evil?: string, section = "dependencies") =>
    `\n  ${dir}:\n    ${section}:\n      chalk:\n        specifier: ${CATALOG}\n        version: 1.0.0\n${evil === undefined ? "" : `      evil:\n        specifier: ${CATALOG}\n        version: ${evil}\n`}`;
  const locked = (body: string, version = "9.0") => `lockfileVersion: '${version}'\n\nimporters:\n${body}`;
  /** A change that adds `evil` with `catalog:` at the root, with the lockfile that comes with it. */
  const adds = (head: string, more: Side = {}) =>
    change(
      { "package.json": deps(["chalk"]), "pnpm-lock.yaml": locked(importer(".")) },
      { "package.json": deps(["chalk", "evil"]), "pnpm-lock.yaml": head, ...more },
    );

  it("is always looked up when it is added: a lockfile only adds the package it shows", () => {
    const packages = (tarball: string) =>
      `\npackages:\n\n  chalk@1.0.0:\n    resolution: {integrity: sha512-AA==, tarball: ${tarball}}\n`;
    const cases: Array<[string, CheckInput, string[]]> = [
      ["a plain version", adds(locked(importer(".", "1.0.0"))), ["evil"]],
      ["its own name with a version", adds(locked(importer(".", "/evil@1.0.0"), "6.0")), ["evil"]],
      ["a registry the settings name", adds(locked(importer(".", "evil@corp:1.0.0"))), ["evil"]],
      ["a location", adds(locked(importer(".", "evil@https://x.example/evil.tgz"))), ["evil"]],
      ["an importer that does not list it", adds(`${locked(importer("."))}\n`), ["evil"]],
      ["another package everywhere", adds(locked(importer(".", "chalk@1.0.0"))), ["chalk", "evil"]],
      ["another package, version 6", adds(locked(importer(".", "/chalk@1.0.0"), "6.0")), ["chalk", "evil"]],
      [
        "another package whose entry has the tarball of this one",
        adds(`${locked(importer(".", "chalk@1.0.0"))}${packages(`${REGISTRY}/evil/-/evil-1.0.0.tgz`)}`),
        ["chalk", "evil"],
      ],
      [
        "another package in another section",
        adds(locked(`${importer(".", "1.0.0")}${importer(".", "chalk@1.0.0", "devDependencies").slice(6)}`)),
        ["chalk", "evil"],
      ],
      [
        "another package in the first document",
        adds(`---\n${locked(importer(".", "chalk@1.0.0"))}\n---\n${locked(importer(".", "1.0.0"))}`),
        ["chalk", "evil"],
      ],
      // Settings the check does not read choose the lockfile (`lockfileDir`, `gitBranchLockfile`).
      [
        "a lockfile in another directory",
        adds(locked(importer(".", "chalk@1.0.0")), { "locks/pnpm-lock.yaml": locked(importer("..", "1.0.0")) }),
        ["chalk", "evil"],
      ],
      [
        "a lockfile of another package manager",
        adds(locked(importer(".", "chalk@1.0.0")), { "yarn.lock": "__metadata:\n  version: 8\n" }),
        ["chalk", "evil"],
      ],
    ];
    for (const [label, input, expected] of cases) expect(names(input), label).toEqual(expected);
    // A finding for each name the registry does not know, both at the line of the dependency.
    expect(findings(adds(locked(importer(".", "chalk@1.0.0"))))).toEqual([
      "D01 package.json evil",
      "D01 package.json evil",
    ]);
  });

  it("is looked up beside what a lockfile planted in the project's directory shows", () => {
    expect(names(dependencyCase("lookups-pnpm-catalog/planted-lockfile"))).toEqual(["chalk", "evil"]);
    const planted = { "packages/app/pnpm-lock.yaml": locked(importer(".", "chalk@1.0.0")) };
    const input = change({ [APP]: deps(["chalk"]) }, { [APP]: deps(["chalk", "evil"]), ...planted });
    expect(names(input), "no other lockfile").toEqual(["chalk", "evil"]);
    const above = { ...input, repoFiles: [...input.repoFiles, "pnpm-lock.yaml"] };
    expect(names(above), "one above that did not change").toEqual(["chalk", "evil"]);
  });

  it("fails closed on a version or an importer pnpm does not write", () => {
    const unread = (input: CheckInput) => run(input).dependencies?.unread;
    const unparsable = [{ path: "pnpm-lock.yaml", reason: "unparsable" }];
    for (const version of ["chalk", "chalk@^1.0.0", "chalk@latest", "1.0.0@chalk", "'@x@1.0.0'", "'_x@1.0.0'", "''"]) {
      expect(unread(adds(locked(importer(".", version)))), version).toEqual(unparsable);
    }
    const second = adds(locked(`${importer(".", "1.0.0")}${importer("''", "chalk@1.0.0")}`));
    expect(unread(second)).toEqual(unparsable);
    expect(unread(adds(locked(importer(".", "1.0.0"))))).toBeUndefined();
  });

  it("is not sent for a changed one that may be private", () => {
    const from = (spec: string, version: string, to: string) =>
      change(
        { "package.json": manifest({ dependencies: { key: spec } }), "pnpm-lock.yaml": lock({ key: [spec, version] }) },
        { "package.json": KEY, "pnpm-lock.yaml": lock({ key: [CATALOG, to] }) },
      );
    expect(names(from("workspace:*", "link:key", "1.0.0"))).toEqual([]);
    expect(names(from("npm:chalk@^1.0.0", "chalk@1.0.0", "key@corp:1.0.0"))).toEqual([]);
    expect(names(from("npm:chalk@^1.0.0", "chalk@1.0.0", "evil@1.0.0"))).toEqual(["evil"]);
  });
});

describe("an override pnpm applied", () => {
  it("is looked up when only pnpm-workspace.yaml holds it", () => {
    const input = dependencyCase("lookups-pnpm-catalog/workspace-override");
    expect(names(input)).toEqual(["fresh-override"]);
    expect(findings(input)).toEqual(["D01 pnpm-lock.yaml ms"]);
  });

  it("is looked up when it names the public registry as pnpm 11 does", () => {
    const side = (spec: string) => ({ "pnpm-lock.yaml": lock({}, { overrides: { ms: spec } }) });
    expect(names(change(side("^2.0.0"), side("npmjs:evil@^1.0.0")))).toEqual(["evil"]);
    expect(names(change(side("npm:evil@^1.0.0"), side("npmjs:evil@^1.1.0")))).toEqual([]);
    expect(names(change(side("^2.0.0"), side("npmjs:^2.1.0")))).toEqual([]);
  });

  it("is not hidden by another override of the same selector in a package.json", () => {
    const at = (path: string) => {
      const pnpm = (spec: string) => manifest({ pnpm: { overrides: { ms: spec } } });
      return change(
        { "package.json": manifest({}), [path]: pnpm("^2.0.0"), "pnpm-lock.yaml": lock({}, { overrides: {} }) },
        {
          "package.json": manifest({}),
          [path]: pnpm("^2.1.0"),
          "pnpm-lock.yaml": lock({}, { overrides: { ms: "npm:evil@^1.0.0" } }),
        },
      );
    };
    expect(names(at("package.json"))).toEqual(["evil"]);
    expect(names(at("packages/app/package.json"))).toEqual(["evil"]);
  });

  it("gives one finding, at the package.json, when that declares it", () => {
    const side = (spec: string) => ({
      "package.json": manifest({ pnpm: { overrides: { "debug>ms": spec } } }),
      "pnpm-lock.yaml": lock({}, { overrides: { "debug>ms": spec } }),
    });
    expect(findings(change(side("^2.0.0"), side("npm:evil@^1.0.0")))).toEqual(["D01 package.json debug>ms"]);
    expect(findings(change(side("npm:evil@^1.0.0"), side("npm:evil@^1.1.0")))).toEqual([]);
  });

  it("is looked up by its URL beside a dependency of that name which is kept in the job", () => {
    const url = `${REGISTRY}/evil/-/evil-1.0.0.tgz`;
    const corp = `\n  evil@9.9.9:\n    resolution: {integrity: sha512-AA==, tarball: https://${HOST}/evil/-/evil-9.9.9.tgz}\n`;
    const side = (dependencies: Side, overrides: Side, packages = "") => ({
      "package.json": manifest({ dependencies }),
      "pnpm-lock.yaml": lock(
        Object.fromEntries(
          Object.entries(dependencies).map(([name, spec]): [string, [string, string]] => [name, [spec, "evil@9.9.9"]]),
        ),
        { overrides, packages },
      ),
    });
    const x = { x: "npm:evil@^1.0.0" };
    expect(names(change(side({}, {}), side(x, { ms: url }, corp)), WITH_HOST)).toEqual(["evil"]);
    expect(names(change(side({}, {}), side(x, {}, corp)), WITH_HOST), "control").toEqual([]);
  });

  it("is D05 for a public registry URL that is not spelled plainly", () => {
    const side = (spec: string) => ({ "pnpm-lock.yaml": lock({}, { overrides: { ms: spec } }) });
    const odd = `${REGISTRY}//evil/-/evil-1.0.0.tgz`;
    expect(findings(change(side("^2.0.0"), side(odd)))).toEqual(["D05 pnpm-lock.yaml ms"]);
    expect(findings(change(side("^2.0.0"), side(`${REGISTRY}/evil/-/evil-1.0.0.tgz`)))).toEqual([
      "D01 pnpm-lock.yaml ms",
    ]);
  });
});

describe("pnpm.packageExtensions", () => {
  const side = (dependencies: Side, section = "dependencies", checksum = "A") => ({
    "package.json": manifest({ pnpm: { packageExtensions: { "debug@4": { [section]: dependencies } } } }),
    "pnpm-lock.yaml": `${lock({})}`.replace(
      "importers:",
      `packageExtensionsChecksum: sha256-${checksum}=\n\nimporters:`,
    ),
  });

  it("is read like the dependency sections, for every section an extension can have", () => {
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const to = (spec: string, from: Side = {}) => change(side(from, section), side({ key: spec }, section, "B"));
      expect(names(to("^1.0.0")), section).toEqual(["key"]);
      expect(names(to("npm:evil@^1.0.0")), section).toEqual(["evil"]);
      expect(names(to("npm:@corp/key@^1.0.0")), section).toEqual([]);
      expect(names(to("^2.0.0", { key: "^1.0.0" })), section).toEqual([]);
      expect(names(to("npm:evil@^1.0.0", { key: "^1.0.0" })), section).toEqual(["evil"]);
      expect(findings(to("github:corp/key")), section).toEqual(["D05 package.json key"]);
    }
  });

  it("is no lockfile drift: the lockfile records it by a checksum, wherever pnpm's settings hold it", () => {
    expect(findings(change(side({}), side({ key: "^1.0.0" }, "dependencies", "B")))).toEqual(["D01 package.json key"]);
    const moved = dependencyCase("lookups-pnpm-catalog/extension-moved");
    expect(names(moved)).toEqual([]);
    expect(findings(moved)).toEqual([]);
  });

  it("is not sent while the lockfile beside the manifest did not change, since it was not read", () => {
    const base = side({});
    const added = (more: Side) => change(base, { ...side({ "corp-plug": "^1.0.0" }), ...more });
    expect(names(added({ "pnpm-lock.yaml": base["pnpm-lock.yaml"] }))).toEqual([]);
    expect(findings(added({ "pnpm-lock.yaml": base["pnpm-lock.yaml"] }))).toEqual([]);
    expect(names(added({ "pnpm-lock.yaml": side({}, "dependencies", "B")["pnpm-lock.yaml"] })), "control").toEqual([
      "corp-plug",
    ]);
    // Its source is judged all the same.
    const git = { ...side({ key: "github:corp/key" }), "pnpm-lock.yaml": base["pnpm-lock.yaml"] };
    expect(findings(change(base, git))).toEqual(["D05 package.json key"]);
  });

  it("ignores what is no dependency", () => {
    for (const extensions of [[], "x", { debug: "x" }, { debug: { dependencies: ["x"] } }, { debug: {} }]) {
      const text = manifest({ pnpm: { packageExtensions: extensions } });
      const input = change({ "package.json": manifest({}) }, { "package.json": text });
      expect(plan(input)).toEqual({ planned: [], overCap: 0 });
    }
  });
});

describe("reading catalogs and overrides is linear", { timeout: 120_000 }, () => {
  it("in projects that use an entry and in overrides", async () => {
    const make = (size: number, version: (i: number) => string) => {
      const each = (of: (i: number) => string) => Array.from({ length: size }, (_, i) => of(i)).join("");
      return `lockfileVersion: '9.0'\n\noverrides:\n${each((i) => `  o${i}: npm:${version(i)}\n`)}\nimporters:\n\n${each(
        (i) =>
          `  p${i}:\n    dependencies:\n      key:\n        specifier: ${CATALOG}\n        version: ${version(i)}\n`,
      )}`;
    };
    const timed = (size: number) => {
      const input = change(
        { "pnpm-lock.yaml": make(size, (i) => `a${i}@1.0.0`) },
        { "pnpm-lock.yaml": make(size, (i) => `b${i}@1.0.0`) },
      );
      expect(plan(input)?.planned).toHaveLength(50);
      return () => void plan(input);
    };
    const growth = await measureGrowth(timed(1_000), timed(4_000));
    expect(growth.ratio, growth.detail).toBeLessThan(8);
    const start = threadCpuMs();
    const hostile = `evil@${"a".repeat(200_000)}`;
    for (const version of [
      hostile,
      "@".repeat(200_000),
      `${"a".repeat(200_000)}(`,
      `1.1.${"1".repeat(200_000)}x`,
      `a@${"a".repeat(200_000)}`,
      `1.1.1-${"-".repeat(200_000)}@`,
    ])
      catalogTarget("key", version, 1);
    expect(threadCpuMs() - start).toBeLessThan(1_000);
  });
});
