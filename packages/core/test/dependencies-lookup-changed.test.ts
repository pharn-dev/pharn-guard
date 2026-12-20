import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import type { DependencyLookupResult } from "../src/dependencies/lookup.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSourceSide, TestSources } from "../src/testSources.js";
import { dependencyCase, run, sideFiles } from "./dependencies-helpers.js";
import { FIXTURES } from "./helpers.js";

// An existing dependency whose spec changes so that the install asks the public registry for another package is looked up
// (D01 to D03) like an added one. A version change of the same package is not, and the dependency's own name, which may
// be private, is sent only when a governing lockfile installs it from an explicit public registry URL.

const HOST = "npm.corp.example";
const WITH_HOST: DependencySettingsLayers = { input: "lookup", allowedHosts: [HOST] };
const NO_HOST: DependencySettingsLayers = { input: "lookup" };
const REGISTRY = "https://registry.npmjs.org";
const FILES = "https://files.pythonhosted.org/packages/aa/bb/cc";
const GIT = "git+ssh://git@git.corp.example/corp/key.git";
const tgz = (name: string, host = REGISTRY) => `${host}/${name}/-/${name}-1.0.0.tgz`;

function plan(input: CheckInput, layers: DependencySettingsLayers = WITH_HOST, siblings?: TestSourceSide) {
  return planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings(layers),
    siblings,
  );
}
const names = (input: CheckInput, layers?: DependencySettingsLayers, siblings?: TestSourceSide) =>
  (plan(input, layers, siblings)?.planned ?? []).map((p) => p.name);

/** The report of a run whose registry knows none of the planned packages; schema-validated. */
function report(input: CheckInput, layers: DependencySettingsLayers = WITH_HOST, siblings?: TestSourceSide) {
  const results = (plan(input, layers, siblings)?.planned ?? []).map(
    (planned): DependencyLookupResult => ({ ...planned, outcome: "not-found" }),
  );
  return run({
    ...input,
    dependencySettings: layers,
    dependencyLookups: { headTime: Date.UTC(2026, 10, 8), results, siblings },
  });
}

interface Lock {
  path: string;
  head: string;
  /** The copy at the merge base: `head` by default, null for a lockfile the change adds. */
  base?: string | null;
  /** Whether the change leaves the lockfile alone. */
  untouched?: boolean;
}

/** A change of one manifest from `base` to `head`, with the lockfiles given; the diff is in path order, as git writes it. */
function change(path: string, base: string, head: string, locks: Lock[] = [], tracked: string[] = []): CheckInput {
  const section = (at: string, added = false) =>
    `diff --git a/${at} b/${at}\n--- ${added ? "/dev/null" : `a/${at}`}\n+++ b/${at}\n@@ -1 +1 @@\n-a\n+b\n`;
  const touched = [{ path, base }, ...locks.filter((lock) => lock.untouched !== true)].sort((a, b) =>
    a.path < b.path ? -1 : 1,
  );
  const before = locks.filter((lock) => lock.base !== null);
  return {
    ...dependencyCase("lookups-changed-spec/npm"),
    diff: { text: touched.map((file) => section(file.path, file.base === null)).join("") },
    repoFiles: [path, ...locks.map((lock) => lock.path), ...tracked],
    dependencySources: {
      base: {
        files: [{ path, text: base }, ...before.map((l) => ({ path: l.path, text: l.base ?? l.head }))],
        dropped: [],
      },
      head: { files: [{ path, text: head }, ...locks.map((l) => ({ path: l.path, text: l.head }))], dropped: [] },
    },
  };
}

const manifest = (members: Record<string, unknown>) => JSON.stringify({ name: "demo", version: "1.0.0", ...members });
/** A package.json whose dependency `key` goes from the spec `from` to `to`. */
const spec = (from: string, to: string, locks: Lock[] = [], section = "dependencies", key = "key") =>
  change("package.json", manifest({ [section]: { [key]: from } }), manifest({ [section]: { [key]: to } }), locks);

const berry = (entries = "") =>
  `__metadata:\n  version: 8\n\n"demo@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "demo@workspace:."\n  linkType: soft\n${entries}`;
const CLASSIC = `# yarn lockfile v1\n\n\nchalk@^5.3.0:\n  version "5.3.0"\n  resolved "${tgz("chalk")}#01"\n`;
/** A package-lock.json that installs each `node_modules` path from the URL given. */
const npmLock = (installs: Record<string, string | undefined> = {}) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": {},
      ...Object.fromEntries(
        Object.entries(installs).map(([at, resolved]) => [`node_modules/${at}`, { version: "1.0.0", resolved }]),
      ),
    },
  });
const pnpmLock = (...packages: string[]) =>
  `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\npackages:\n${packages.map((key) => `\n  ${key}:\n    resolution: {integrity: sha512-AA==}\n`).join("")}`;

const NPM: Lock = { path: "package-lock.json", head: npmLock() };
const BERRY: Lock = { path: "yarn.lock", head: berry() };
const YARN: Lock = { path: "yarn.lock", head: CLASSIC };
const PNPM: Lock = { path: "pnpm-lock.yaml", head: pnpmLock("key@1.0.0") };

describe("the changed specs of each package manager", () => {
  /** The packages each lockfile lets through: `fresh-own` only where the lockfile names its public registry host. */
  const managers: Array<[string, string[]]> = [
    ["npm", ["fresh-alias", "fresh-override", "fresh-own", "fresh-url"]],
    ["yarn-classic", ["fresh-alias", "fresh-override", "fresh-own", "fresh-url"]],
    ["pnpm", ["fresh-alias", "fresh-override", "fresh-url"]],
    ["yarn-berry", ["fresh-alias", "fresh-override", "fresh-url"]],
  ];
  /** The key in the package.json that installs each of them. */
  const keys: Record<string, string> = {
    "fresh-alias": "chalk",
    "fresh-override": "minimist",
    "fresh-own": "fresh-own",
    "fresh-url": "debug",
  };

  for (const [manager, expected] of managers) {
    it(`${manager}: looks up the other package a changed spec installs, and no private name beside it`, () => {
      const input = dependencyCase(`lookups-changed-spec/${manager}`);
      for (const layers of [WITH_HOST, NO_HOST]) {
        expect(names(input, layers)).toEqual(expected);
        const found = report(input, layers);
        expect(found.verdict).toBe("fail");
        expect(found.dependencies?.lookups).toBe("done");
        expect(found.dependencies?.unread).toBeUndefined();
        const d01 = found.dependencies?.signals.filter((s) => s.id === "D01") ?? [];
        // Each finding names the package that was looked up, at the line of the key that installs it.
        const head = sideFiles(`${FIXTURES}dependencies/lookups-changed-spec/${manager}/head`);
        const lines = head.find((file) => file.path === "package.json")?.text.split("\n") ?? [];
        const keyAt = (line: number | null) => lines[(line ?? 0) - 1]?.split('"')[1];
        expect(d01.map((s) => [s.name, keyAt(s.line)]).sort()).toEqual(expected.map((name) => [name, keys[name]]));
        expect(found.dependencies?.signals.some((s) => s.id === "D04")).toBe(false);
      }
    });

    it(`${manager}: looks up nothing for a version change of the same package`, () => {
      const name = `lookups-changed-spec/${manager}-bump`;
      const input = dependencyCase(name);
      const siblings = { files: sideFiles(`${FIXTURES}dependencies/${name}/siblings`), dropped: [] };
      for (const layers of [WITH_HOST, NO_HOST]) {
        // No workspace manifest is asked for either: the change of `workspace:*` to a range sends nothing.
        expect(plan(input, layers)).toEqual({ planned: [], overCap: 0 });
        expect(names(input, layers, siblings)).toEqual([]);
      }
      const found = report(input);
      expect(found.dependencies?.lookups).toBe("done");
      expect(found.dependencies?.checked).toBeGreaterThan(0);
      expect(found.dependencies?.signals).toEqual([]);
    });
  }
});

describe("a changed spec", () => {
  it("is looked up by the package the new spec names when the old one installed another", () => {
    const cases: Array<[string, string, string[]]> = [
      // An alias, or a direct URL, of another package.
      ["^1.0.0", "npm:evil@^1.0.0", ["evil"]],
      ["^1.0.0", tgz("evil"), ["evil"]],
      ["npm:chalk@^1.0.0", "npm:evil@^1.0.0", ["evil"]],
      ["npm:@corp/x@^1.0.0", "npm:evil@^1.0.0", ["evil"]],
      ["npm:chalk@^1.0.0", tgz("evil"), ["evil"]],
      [tgz("chalk"), tgz("evil"), ["evil"]],
      [tgz("chalk"), "npm:evil@^1.0.0", ["evil"]],
      ["workspace:*", "npm:evil@^1.0.0", ["evil"]],
      [GIT, "npm:evil@^1.0.0", ["evil"]],
      ["file:../x", tgz("evil"), ["evil"]],
      ["catalog:", "npm:evil@^1.0.0", ["evil"]],
      // The public package of the name: a range may have installed a private one.
      ["^1.0.0", tgz("key"), ["key"]],
      ["npm:key@^1.0.0", tgz("key"), ["key"]],
      // The same package in another version or spelling.
      ["^1.0.0", "^2.0.0", []],
      ["^1.0.0", "latest", []],
      ["^1.0.0", "catalog:", []],
      ["^1.0.0", "npm:key@^2.0.0", []],
      ["npm:key@^1.0.0", "^2.0.0", []],
      ["npm:chalk@^1.0.0", "npm:chalk@^2.0.0", []],
      [tgz("chalk"), `${REGISTRY}/chalk/-/chalk-9.0.0.tgz`, []],
      [tgz("chalk"), "npm:chalk@^1.0.0", []],
      [tgz("key"), "^2.0.0", []],
      // Nothing is asked of a public registry, or the package is scoped.
      ["^1.0.0", "npm:@corp/key@^1.0.0", []],
      ["^1.0.0", tgz("key", `https://${HOST}`), []],
      ["^1.0.0", "workspace:*", []],
      ["^1.0.0", GIT, []],
      // The dependency's own name, which the old spec shows may be a local or a private one.
      ["npm:evil@^1.0.0", "^1.0.0", []],
      ["npm:@corp/key@^1.0.0", "^1.0.0", []],
      ["workspace:*", "^1.0.0", []],
      ["workspace:*", "npm:key@^1.0.0", []],
      ["npm:evil@^1.0.0", "npm:key@^1.0.0", []],
      [GIT, "^1.0.0", []],
      ["corp/key#v1.0.0", "^1.0.0", []],
      ["file:../key", "^1.0.0", []],
      [tgz("key", `https://${HOST}`), "^1.0.0", []],
    ];
    for (const [from, to, expected] of cases) {
      for (const lock of [NPM, YARN, PNPM, BERRY]) {
        expect(names(spec(from, to, [lock])), `${lock.path}: ${from} -> ${to}`).toEqual(expected);
      }
      expect(names(spec(from, to)), `no lockfile: ${from} -> ${to}`).toEqual(expected);
      expect(names(spec(from, to, [NPM], "peerDependencies")), `peer: ${from} -> ${to}`).toEqual(expected);
    }
  });

  it("sends the dependency's own name only when a lockfile that governs it names the public registry for it", () => {
    const toRange = ["npm:evil@^1.0.0", "npm:@corp/key@^1.0.0", "workspace:*", GIT, "file:../key"];
    for (const from of toRange) {
      const to = (head: string, path = "package-lock.json") => {
        const locks = [{ path, head }];
        const found = names(spec(from, "^1.0.0", locks));
        // An alias of its own name is the same request.
        expect(names(spec(from, "npm:key@^1.0.0", locks)), from).toEqual(found);
        return found;
      };
      expect(to(npmLock({ key: tgz("key") })), from).toEqual(["key"]);
      const classic = (host: string) =>
        `# yarn lockfile v1\n\n\nkey@^1.0.0:\n  version "1.0.0"\n  resolved "${tgz("key", host)}#01"\n`;
      expect(to(classic("https://registry.yarnpkg.com"), "yarn.lock"), from).toEqual(["key"]);
      // A private host, no host, another package's URL, and formats that record no host.
      expect(to(npmLock({ key: tgz("key", `https://${HOST}`) })), from).toEqual([]);
      expect(to(npmLock({ key: undefined })), from).toEqual([]);
      expect(to(npmLock({ key: tgz("other") })), from).toEqual([]);
      expect(to(classic(`https://${HOST}`), "yarn.lock"), from).toEqual([]);
      expect(to(pnpmLock("key@1.0.0"), "pnpm-lock.yaml"), from).toEqual([]);
      const entry = `\n"key@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "key@npm:1.0.0"\n  linkType: hard\n`;
      expect(to(berry(entry), "yarn.lock"), from).toEqual([]);
    }
    // A public copy in a lockfile of another directory proves nothing for this manifest.
    const elsewhere = { path: "a-tool/package-lock.json", head: npmLock({ key: tgz("key") }) };
    expect(names(spec("workspace:*", "^1.0.0", [NPM, elsewhere]))).toEqual([]);
    // Nor does one beside a lockfile that resolves the name privately.
    const both = [
      { path: "package-lock.json", head: npmLock({ key: tgz("key") }) },
      {
        path: "yarn.lock",
        head: CLASSIC.replace(tgz("chalk"), tgz("key", `https://${HOST}`)).replace("chalk@", "key@"),
      },
    ];
    expect(names(spec("workspace:*", "^1.0.0", both))).toEqual([]);
  });

  it("sends the package a pnpm workspace: alias named before under the same rule", () => {
    const from = "workspace:corp-bar@*";
    for (const to of ["npm:corp-bar@^1.0.0", "npm:corp-bar"]) {
      expect(names(spec(from, to, [PNPM])), to).toEqual([]);
      const entry = { path: "package-lock.json", head: npmLock({ key: tgz("corp-bar") }) };
      expect(names(spec(from, to, [entry])), to).toEqual(["corp-bar"]);
    }
    // Any other package is still looked up, and so is that one when the old spec does not name it.
    expect(names(spec(from, "npm:evil@^1.0.0", [PNPM]))).toEqual(["evil"]);
    expect(names(spec(from, tgz("corp-bar"), [PNPM]))).toEqual(["corp-bar"]);
    expect(names(spec("workspace:*", "npm:corp-bar@^1.0.0", [PNPM]))).toEqual(["corp-bar"]);
  });

  it("reads the package inside a yarn patch or an alias of either spec", () => {
    const patch = (inner: string) =>
      `patch:${inner.replace(/@(?=[^@]*$)(.*)/, (_at, range) => `@${encodeURIComponent(range)}`)}#~/.yarn/patches/x.patch`;
    const cases: Array<[string, string, string[]]> = [
      // Another package from the registry.
      ["^1.0.0", patch("evil@npm:^1.0.0"), ["evil"]],
      ["npm:chalk@^1.0.0", patch("evil@npm:^1.0.0"), ["evil"]],
      [patch("chalk@npm:^1.0.0"), patch("evil@npm:^1.0.0"), ["evil"]],
      [patch("chalk@npm:^1.0.0"), "npm:evil@^1.0.0", ["evil"]],
      [patch("corp-bar@workspace:*"), "npm:evil@^1.0.0", ["evil"]],
      ["npm:corp-bar@workspace:*", patch("evil@npm:^1.0.0"), ["evil"]],
      ["^1.0.0", "npm:foo@npm:evil@^1.0.0", ["evil"]],
      // The same package, patched or not.
      ["^1.0.0", patch("key@npm:^1.0.0"), []],
      [patch("key@npm:^1.0.0"), "^2.0.0", []],
      ["npm:chalk@^1.0.0", patch("chalk@npm:^1.0.0"), []],
      [patch("chalk@npm:^1.0.0"), "npm:chalk@^2.0.0", []],
      ["npm:foo@npm:chalk@^1.0.0", "npm:chalk@^1.0.0", []],
      // Into the workspace: nothing is asked of a registry.
      ["^1.0.0", patch("corp-bar@workspace:packages/bar"), []],
      ["^1.0.0", "npm:corp-bar@workspace:*", []],
      ["npm:chalk@^1.0.0", "npm:foo@npm:corp-bar@workspace:*", []],
      // Out of it, or out of a git, path or URL source: the old spec shows that the name may be private.
      [patch("corp-bar@workspace:packages/bar"), "npm:corp-bar@^1.0.0", []],
      [patch("corp-bar@workspace:packages/bar"), patch("corp-bar@npm:^1.0.0"), []],
      ["npm:corp-bar@workspace:*", "npm:corp-bar@^1.0.0", []],
      ["npm:corp-bar@workspace:*", patch("corp-bar@npm:^1.0.0"), []],
      ["npm:foo@npm:corp-bar@workspace:*", "npm:corp-bar@^1.0.0", []],
      ["npm:foo@workspace:corp-bar@*", "npm:corp-bar@^1.0.0", []],
      [`npm:corp-bar@${GIT}`, "npm:corp-bar@^1.0.0", []],
      ["npm:corp-bar@file:../bar", "npm:corp-bar@^1.0.0", []],
      [`npm:corp-bar@${tgz("corp-bar", `https://${HOST}`)}`, "npm:corp-bar@^1.0.0", []],
      [patch("key@workspace:packages/key"), "^1.0.0", []],
      // A direct URL on the public registry is asked for by that URL.
      [patch("corp-bar@workspace:packages/bar"), tgz("corp-bar"), ["corp-bar"]],
    ];
    for (const [from, to, expected] of cases) {
      for (const lock of [BERRY, YARN, PNPM, NPM]) {
        expect(names(spec(from, to, [lock])), `${lock.path}: ${from} -> ${to}`).toEqual(expected);
      }
      expect(names(spec(from, to)), `no lockfile: ${from} -> ${to}`).toEqual(expected);
    }
    // With the package on the public registry in a lockfile that governs the manifest, the name is no secret.
    const proven = { path: "package-lock.json", head: npmLock({ key: tgz("corp-bar") }) };
    for (const from of [patch("corp-bar@workspace:packages/bar"), "npm:corp-bar@workspace:*", `npm:corp-bar@${GIT}`]) {
      expect(names(spec(from, "npm:corp-bar@^1.0.0", [proven])), from).toEqual(["corp-bar"]);
    }
  });

  it("is not a requirement the change left alone beside one of the same name with another marker", () => {
    const input = dependencyCase("lookups-changed-spec/markers");
    expect(plan(input)).toEqual({ planned: [{ ecosystem: "pypi", name: "evil" }], overCap: 0 });
    const d01 = report(input).dependencies?.signals.filter((s) => s.id === "D01") ?? [];
    expect(d01.map((s) => [s.name, s.line])).toEqual([["evil", 3]]);
  });

  it("counts toward the cap of 50 lookups a run", () => {
    const deps = (of: (i: number) => string) =>
      manifest({ dependencies: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`dep-${i}`, of(i)])) });
    const retargeted = change(
      "package.json",
      deps(() => "^1.0.0"),
      deps((i) => `npm:new-${i}@^1.0.0`),
      [NPM],
    );
    expect(plan(retargeted)?.planned).toHaveLength(50);
    expect(plan(retargeted)?.overCap).toBe(250);
    expect(report(retargeted).dependencies?.lookups).toBe("unavailable");
    const bumped = change(
      "package.json",
      deps(() => "^1.0.0"),
      deps((i) => `^2.0.${i}`),
      [NPM],
    );
    expect(plan(bumped)).toEqual({ planned: [], overCap: 0 });
  });

  it("keeps every exclusion of an added dependency", () => {
    // The lockfile resolves the alias target from the private host.
    const lock = {
      path: "package-lock.json",
      head: npmLock({ "x/node_modules/corp-bar": tgz("corp-bar", `https://${HOST}`) }),
    };
    expect(names(spec("^1.0.0", "npm:corp-bar@^1.0.0", [lock]))).toEqual([]);
    expect(names(spec("^1.0.0", "npm:corp-bar@^1.0.0", [NPM])), "control").toEqual(["corp-bar"]);
    // D04 blocks: the lockfile beside the manifest did not change, so its private names are not known.
    const untouched = spec("^1.0.0", "npm:evil@^1.0.0", [{ ...NPM, untouched: true }]);
    expect(names(untouched)).toEqual([]);
    expect(report(untouched).dependencies?.signals.map((s) => s.id)).toEqual(["D04"]);
    // Off, and for an ecosystem the policy leaves out.
    const input = spec("^1.0.0", "npm:evil@^1.0.0", [NPM]);
    expect(names(input, { input: "auto" })).toEqual([]);
    expect(names(input, { input: "never" })).toEqual([]);
    // A workspace package proven by the lockfile stays out even where the lockfile also has its public name in a URL.
    const linked = (extra: Record<string, unknown>) =>
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { workspaces: ["packages/*"] },
          "node_modules/key": { resolved: "packages/key", link: true },
          "packages/key": { name: "key", version: "1.0.0" },
          ...extra,
        },
      });
    const root = {
      path: "package-lock.json",
      base: linked({}),
      head: linked({ "node_modules/z": { resolved: tgz("key") } }),
    };
    const workspace = change(
      "package.json",
      manifest({ dependencies: { key: "file:packages/key" } }),
      manifest({ dependencies: { key: "^1.0.0" } }),
      [root],
      ["packages/key/package.json"],
    );
    const siblings = {
      files: [{ path: "packages/key/package.json", text: `{"name":"key","version":"1.0.0"}` }],
      dropped: [],
    };
    expect(names(workspace, WITH_HOST, siblings)).toEqual([]);
    expect(names(workspace), "control: not proven without the manifest").toEqual(["key"]);
  });

  it("compares an npm: spec with no package name as each governing package manager reads it", () => {
    const cases: Array<[string, string, string[], string[], string[]]> = [
      // Old and new spec, then what yarn berry, npm and pnpm are asked for that they were not before.
      ["npm:^1.0.0", "npm:^2.0.0", [], [], []],
      ["^1.0.0", "npm:^2.0.0", [], [], []],
      ["npm:1.0.0", "npm:2.0.0", [], ["2.0.0"], ["2.0.0"]],
      ["^1.0.0", "npm:evil", [], ["evil"], ["evil"]],
      ["npm:next", "npm:evil", [], ["evil"], ["evil"]],
      ["npm:evil", "npm:evil@^1.0.0", ["evil"], [], []],
    ];
    for (const [from, to, asBerry, asNpm, asPnpm] of cases) {
      const label = `${from} -> ${to}`;
      expect(names(spec(from, to, [BERRY])), `berry ${label}`).toEqual(asBerry);
      expect(names(spec(from, to, [NPM])), `npm ${label}`).toEqual(asNpm);
      expect(names(spec(from, to, [YARN])), `classic ${label}`).toEqual(asNpm);
      expect(names(spec(from, to, [PNPM])), `pnpm ${label}`).toEqual(asPnpm);
      // A second lockfile the change plants cannot make a package look as if it had been there.
      const planted = { ...NPM, base: null };
      const either = [...new Set([...asBerry, ...asNpm])];
      expect(names(spec(from, to, [BERRY, planted])), `planted ${label}`).toEqual(either);
    }
    // Where `2.0.0` is only one of two readings, that no such package exists is no finding.
    const version = report(spec("npm:1.0.0", "npm:2.0.0", [PNPM])).dependencies?.signals ?? [];
    expect(version.filter((s) => s.id === "D01")).toEqual([]);
  });

  it("is looked up in every override field when its value brings in another package", () => {
    const fields: Array<[string, (value: unknown) => Record<string, unknown>]> = [
      ["overrides", (value) => ({ overrides: { minimist: value } })],
      ["nested overrides", (value) => ({ overrides: { a: { minimist: value } } })],
      ["resolutions", (value) => ({ resolutions: { "a/minimist": value } })],
      ["pnpm.overrides", (value) => ({ pnpm: { overrides: { "a>minimist": value } } })],
    ];
    const cases: Array<[string, string, string[]]> = [
      ["^1.2.0", "npm:evil@^1.0.0", ["evil"]],
      ["^1.2.0", tgz("evil"), ["evil"]],
      ["npm:chalk@^1.0.0", "npm:evil@^1.0.0", ["evil"]],
      ["^1.2.0", "^1.3.0", []],
      ["^1.2.0", "npm:minimist@^1.3.0", []],
      ["npm:chalk@^1.0.0", "npm:chalk@^2.0.0", []],
      // The overridden package is one the tree already names.
      ["npm:evil@^1.0.0", "^1.3.0", []],
      ["npm:evil@^1.0.0", "npm:ms@^2.0.0", ["ms"]],
    ];
    const lock = { path: "package-lock.json", head: npmLock({ minimist: tgz("minimist") }) };
    for (const [field, of] of fields) {
      for (const [from, to, expected] of cases) {
        const input = change("package.json", manifest(of(from)), manifest(of(to)), [lock]);
        expect(names(input), `${field}: ${from} -> ${to}`).toEqual(expected);
      }
    }
  });

  it("is looked up for PyPI when a direct URL names another project, and not for a version change", () => {
    const requirement = (from: string, to: string) => names(change("requirements.txt", `${from}\n`, `${to}\n`));
    const project = (dep: string) => `[project]\nname = "demo"\ndependencies = [${JSON.stringify(dep)}]\n`;
    const pyproject = (from: string, to: string) => names(change("pyproject.toml", project(from), project(to)));
    const cases: Array<[string, string, string[]]> = [
      ["key==1.0", `key @ ${FILES}/evil-1.0.tar.gz`, ["evil"]],
      [`key @ ${FILES}/key-1.0.tar.gz`, `key @ ${FILES}/evil-1.0.tar.gz`, ["evil"]],
      [`key @ ${FILES}/Evil_Pkg-1.0.tar.gz`, `key @ ${FILES}/evil.pkg-2.0.tar.gz`, []],
      ["key==1.0", "key==2.0", []],
      ["key @ git+https://git.corp.example/key.git", "key==2.0", []],
    ];
    for (const [from, to, expected] of cases) {
      expect(requirement(from, to), `${from} -> ${to}`).toEqual(expected);
      expect(pyproject(from, to), `${from} -> ${to}`).toEqual(expected);
    }
    // uv.lock names the index it resolved the project from.
    const uv = (registry: string) =>
      names(
        change("pyproject.toml", project("Key @ git+https://git.corp.example/key.git"), project("Key>=2.0"), [
          {
            path: "uv.lock",
            head: `version = 1\n\n[[package]]\nname = "key"\nversion = "2.0"\nsource = { registry = "${registry}" }\n`,
          },
        ]),
      );
    expect(uv("https://pypi.org/simple")).toEqual(["key"]);
    expect(uv("https://pypi.corp.example/simple")).toEqual([]);
  });
});
