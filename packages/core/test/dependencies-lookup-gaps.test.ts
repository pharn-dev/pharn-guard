import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import type { DependencyLookupResult } from "../src/dependencies/lookup.js";
import { parseNpmLock } from "../src/dependencies/npmLock.js";
import { parsePnpmLock } from "../src/dependencies/pnpmLock.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { inPlainRange, siblingDirectory, workspaceLinks } from "../src/dependencies/siblings.js";
import { isPublicPackageUrl } from "../src/dependencies/urls.js";
import { parseYarnLock } from "../src/dependencies/yarnLock.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSourceFile, TestSourceSide, TestSources } from "../src/testSources.js";
import { dependencyCase, run, sideFiles } from "./dependencies-helpers.js";
import { FIXTURES } from "./helpers.js";

// The three lookup gaps the review of CORE-1248 left open: a public copy of a name that also has a private one, an
// unscoped workspace sibling declared with a version range, and the target of a yarn alias. Two rules hold in every case:
// a private name is never planned for a public lookup, and a pull request cannot skip D01 to D03 with an entry it writes.

const HOST = "npm.corp.example";
const HEAD_TIME = Date.UTC(2026, 10, 8);
const WITH_HOST: DependencySettingsLayers = { input: "lookup", allowedHosts: [HOST] };
const NO_HOST: DependencySettingsLayers = { input: "lookup" };
const LAYERS = [WITH_HOST, NO_HOST];

type Side = "base" | "head";
type Edit = (side: Side | "siblings", path: string, text: string) => string;
const asIs: Edit = (_side, _path, text) => text;

const filesOf = (side: TestSourceSide): TestSourceFile[] => ("unavailable" in side ? [] : side.files);

/** A fixture case, each file passed through `edit`, with the untouched sibling manifests beside it. */
function load(name: string, edit: Edit = asIs) {
  const input = dependencyCase(name);
  const sources = input.dependencySources as TestSources;
  const side = (at: Side): TestSourceSide => ({
    files: filesOf(sources[at]).map(({ path, text }) => ({ path, text: edit(at, path, text) })),
    dropped: [],
  });
  const siblings: TestSourceSide = {
    files: sideFiles(`${FIXTURES}dependencies/${name}/siblings`).map(({ path, text }) => ({
      path,
      text: edit("siblings", path, text),
    })),
    dropped: [],
  };
  return { input: { ...input, dependencySources: { base: side("base"), head: side("head") } } as CheckInput, siblings };
}

function plan(input: CheckInput, layers: DependencySettingsLayers = WITH_HOST, siblings?: TestSourceSide) {
  return planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings(layers),
    siblings,
  );
}

const names = (result: ReturnType<typeof plan>) => (result?.planned ?? []).map((p) => p.name);

/** The planned names when the sibling manifests the plan asks for are read, as the Action does. */
function plannedWithSiblings(at: { input: CheckInput; siblings: TestSourceSide }, layers = WITH_HOST): string[] {
  const asked = plan(at.input, layers)?.siblingManifests;
  if (asked === undefined) return names(plan(at.input, layers));
  const files = filesOf(at.siblings).filter((file) => asked.includes(file.path));
  return names(plan(at.input, layers, { files, dropped: [] }));
}

/** The D01 findings of a run in which the registry knows no package at all; the report is validated. */
function d01(
  at: { input: CheckInput; siblings: TestSourceSide },
  layers = WITH_HOST,
): Array<[string, string | undefined]> {
  const results: DependencyLookupResult[] = plannedWithSiblings(at, layers).map((name) => ({
    ecosystem: at.input.repoFiles.some((path) => path.endsWith("uv.lock")) ? "pypi" : "npm",
    name,
    outcome: "not-found",
  }));
  const report = run({
    ...at.input,
    dependencySettings: layers,
    dependencyLookups: { headTime: HEAD_TIME, results, siblings: at.siblings },
  });
  expect(report.dependencies?.lookups).toBe("done");
  expect(JSON.stringify(report)).not.toContain(HOST);
  return (report.dependencies?.signals ?? []).filter((s) => s.id === "D01").map((s) => [s.path, s.name]);
}

/** Replaces `from`, which must be there, in one file of one side (or of every side). */
const swap =
  (file: string, from: string, to: string, at?: Side | "siblings"): Edit =>
  (side, path, text) => {
    if (path !== file || (at !== undefined && side !== at)) return text;
    if (side === "head" || at !== undefined) expect(text).toContain(from);
    return text.replaceAll(from, to);
  };

describe("a name with a private copy and a public one", () => {
  const PUBLIC = "https://registry.npmjs.org/fresh-pkg/-/fresh-pkg-1.0.0.tgz";

  it("is looked up when an entry of that lockfile names it on the public registry, in npm, pnpm, yarn and uv", () => {
    for (const layers of LAYERS) {
      for (const format of ["npm", "pnpm", "yarn-classic"]) {
        const at = load(`lookups-public-copy/${format}`);
        // `corp-utils` is only private, and the public-looking copy of `hostless-pkg` names no host.
        expect(names(plan(at.input, layers)), format).toEqual(["fresh-pkg"]);
        expect(d01(at, layers), format).toEqual([["package.json", "fresh-pkg"]]);
      }
      const uv = load("lookups-public-copy/uv");
      expect(names(plan(uv.input, layers))).toEqual(["fresh-py"]);
      expect(d01(uv, layers)).toEqual([["pyproject.toml", "Fresh_Py"]]);
    }
  });

  it("is looked up when the pull request plants the private copy beside the public one", () => {
    // The base lockfile holds no copy of `fresh-pkg`, so both entries are the pull request's own.
    const at = load("lookups-public-copy/npm", swap("package-lock.json", '"node_modules/fresh-pkg"', '"x/a"', "base"));
    expect(names(plan(at.input))).toEqual(["fresh-pkg"]);
  });

  it("is looked up however the public URL spells the name", () => {
    for (const path of [
      "%66resh-pkg/-/a.tgz",
      "x/../fresh-pkg/-/a.tgz",
      "/./fresh-pkg/-/a.tgz",
      "fresh-pkg%2F-/a.tgz",
    ]) {
      const at = load(
        "lookups-public-copy/npm",
        swap("package-lock.json", PUBLIC, `https://registry.npmjs.org/${path}`, "head"),
      );
      expect(names(plan(at.input)), path).toEqual(["fresh-pkg"]);
    }
  });

  it("is withheld when the public URL names another package, a scoped one, another ecosystem or cannot be decoded", () => {
    for (const url of [
      "https://registry.npmjs.org/left-pad/-/fresh-pkg-1.0.0.tgz",
      "https://registry.npmjs.org/@corp/fresh-pkg/-/fresh-pkg-1.0.0.tgz",
      "https://files.pythonhosted.org/fresh-pkg/-/fresh-pkg-1.0.0.tgz",
      "https://registry.npmjs.org/fresh-pkg%/-/fresh-pkg-1.0.0.tgz",
    ]) {
      const at = load("lookups-public-copy/npm", swap("package-lock.json", PUBLIC, url, "head"));
      expect(names(plan(at.input)), url).toEqual([]);
    }
  });

  it("is withheld when the public copy names no host in a yarn berry lockfile", () => {
    const berry = `__metadata:\n  version: 8\n\n"fresh-pkg@https://${HOST}/fresh-pkg-0.9.0.tgz":\n  version: 0.9.0\n  resolution: "fresh-pkg@https://${HOST}/fresh-pkg-0.9.0.tgz"\n  linkType: hard\n\n"fresh-pkg@npm:^1.0.0":\n  version: 1.0.0\n  resolution: "fresh-pkg@npm:1.0.0"\n  linkType: hard\n`;
    const at = load("lookups-public-copy/yarn-classic", (_side, path, text) => (path === "yarn.lock" ? berry : text));
    expect(names(plan(at.input))).not.toContain("fresh-pkg");
  });

  it("is withheld when a uv package keeps the PyPI source but downloads a wheel from the private host", () => {
    const at = load(
      "lookups-public-copy/uv",
      swap("uv.lock", "https://files.pythonhosted.org/packages/aa/bb/cc/", `https://${HOST}/files/`, "head"),
    );
    expect(names(plan(at.input, NO_HOST))).toEqual([]);
  });

  it("is withheld when only another lockfile holds the public copy", () => {
    // A lockfile of another project, or a fixture, that gives `corp-utils` a public URL must not release the private name.
    const { input } = load("lookups-public-copy/npm");
    const sources = input.dependencySources as TestSources;
    const other = `{"lockfileVersion":3,"packages":{"":{},"node_modules/corp-utils":{"resolved":"https://registry.npmjs.org/corp-utils/-/corp-utils-2.0.0.tgz"}}}`;
    const path = "docs/demo/package-lock.json";
    const diff = `${(input.diff as { text: string }).text}diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${other}\n`;
    const both: CheckInput = {
      ...input,
      diff: { text: diff },
      repoFiles: [...input.repoFiles, path],
      dependencySources: {
        base: sources.base,
        head: { files: [...filesOf(sources.head), { path, text: other }], dropped: [] },
      },
    };
    expect(names(plan(both))).toEqual(["fresh-pkg"]);
  });
});

describe("isPublicPackageUrl", () => {
  it("accepts only a URL on the ecosystem's registry that names the package", () => {
    expect(isPublicPackageUrl("npm", "https://registry.yarnpkg.com/a/-/a-1.tgz#0123", "a")).toBe(true);
    expect(isPublicPackageUrl("npm", "http://registry.npmjs.org/a/-/a-1.tgz", "a")).toBe(false);
    expect(isPublicPackageUrl("npm", "https://u:p@registry.npmjs.org/a/-/a-1.tgz", "a")).toBe(false);
    expect(isPublicPackageUrl("npm", "https://registry.npmjs.org", "a")).toBe(false);
    expect(isPublicPackageUrl("npm", "https://registry.npmjs.org/b?x=/a/", "a")).toBe(false);
    expect(isPublicPackageUrl("npm", "https://registry.npmjs.org/a/-/a-1.tgz", "-")).toBe(false);
    expect(isPublicPackageUrl("pypi", "https://pypi.org/simple", "a")).toBe(true);
    expect(isPublicPackageUrl("pypi", "https://pypi.org/simple/", "a")).toBe(true);
    expect(isPublicPackageUrl("pypi", "https://pypi.org/other", "a")).toBe(false);
    expect(isPublicPackageUrl("pypi", "https://files.pythonhosted.org/packages/a-1.tar.gz", "a")).toBe(false);
    expect(isPublicPackageUrl("pypi", "https://registry.npmjs.org/simple", "a")).toBe(false);
  });
});

const SIBLING = "lookups-workspace-sibling";
const APP = "packages/app/package.json";
const UI = "packages/ui/package.json";
const NPM_FORMATS = ["npm", "pnpm", "yarn-berry"];

/** `at` with one more manifest, added by the pull request (`added`) or tracked and changed, and the diff to match. */
function withManifest(
  at: { input: CheckInput; siblings: TestSourceSide },
  file: { path: string; base: string | null; head: string },
) {
  const sources = at.input.dependencySources as TestSources;
  const lines = (text: string, sign: string) =>
    text
      .trimEnd()
      .split("\n")
      .map((line) => `${sign}${line}`);
  const count = (text: string) => text.trimEnd().split("\n").length;
  const section =
    file.base === null
      ? [
          `diff --git a/${file.path} b/${file.path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${file.path}`,
          `@@ -0,0 +1,${count(file.head)} @@`,
          ...lines(file.head, "+"),
        ]
      : [
          `diff --git a/${file.path} b/${file.path}`,
          `--- a/${file.path}`,
          `+++ b/${file.path}`,
          `@@ -1,${count(file.base)} +1,${count(file.head)} @@`,
          ...lines(file.base, "-"),
          ...lines(file.head, "+"),
        ];
  const input: CheckInput = {
    ...at.input,
    diff: { text: `${(at.input.diff as { text: string }).text}${section.join("\n")}\n` },
    repoFiles: [...new Set([...at.input.repoFiles, file.path])],
    dependencySources: {
      base: {
        files: [...filesOf(sources.base), ...(file.base === null ? [] : [{ path: file.path, text: file.base }])],
        dropped: [],
      },
      head: { files: [...filesOf(sources.head), { path: file.path, text: file.head }], dropped: [] },
    },
  };
  return { input, siblings: at.siblings };
}

describe("an unscoped workspace sibling declared with a version range", () => {
  it("is withheld, with no D01, in npm, pnpm and yarn berry, and the public package beside it is looked up", () => {
    for (const format of NPM_FORMATS) {
      const at = load(`${SIBLING}/${format}`);
      for (const layers of LAYERS) {
        expect(plan(at.input, layers)?.siblingManifests, format).toEqual([UI]);
        expect(plannedWithSiblings(at, layers), format).toEqual(["left-pad"]);
        expect(d01(at, layers), format).toEqual([[APP, "left-pad"]]);
      }
    }
  });

  it("is withheld in a uv workspace, in the dependencies and in [tool.uv.sources], by its normalized name", () => {
    const at = load(`${SIBLING}/uv`);
    expect(plan(at.input)?.siblingManifests).toEqual(["packages/core/pyproject.toml"]);
    expect(plannedWithSiblings(at)).toEqual(["idna"]);
    expect(d01(at)).toEqual([["packages/app/pyproject.toml", "idna"]]);
  });

  it("is still looked up as a uv build requirement, which no lockfile records", () => {
    const at = load(`${SIBLING}/uv`, (side, path, text) =>
      side === "head" && path === "packages/app/pyproject.toml"
        ? `[build-system]\nrequires = ["corp-core"]\n\n${text}`
        : text,
    );
    expect(plannedWithSiblings(at)).toEqual(["corp-core", "idna"]);
  });

  it("is withheld as a peer dependency", () => {
    const at = load(`${SIBLING}/npm`, (_side, path, text) =>
      path === APP ? text.replace('"dependencies"', '"peerDependencies"') : text,
    );
    expect(plannedWithSiblings(at)).toEqual(["left-pad"]);
  });

  it("is looked up, as before, when its manifest was not read or names another package", () => {
    for (const format of NPM_FORMATS) {
      const at = load(`${SIBLING}/${format}`);
      expect(names(plan(at.input)), format).toEqual(["corp-ui", "left-pad"]);
      const dropped: TestSourceSide = { files: [], dropped: [{ path: UI, reason: "too-large" }] };
      expect(names(plan(at.input, WITH_HOST, dropped)), format).toEqual(["corp-ui", "left-pad"]);
      expect(names(plan(at.input, WITH_HOST, { unavailable: "git failed" })), format).toEqual(["corp-ui", "left-pad"]);
      const other = load(`${SIBLING}/${format}`, swap(UI, '"corp-ui"', '"corp-other"', "siblings"));
      expect(plannedWithSiblings(other), format).toEqual(["corp-ui", "left-pad"]);
    }
  });

  it("is looked up when the link is hand-written: its target is no tracked manifest", () => {
    for (const format of NPM_FORMATS) {
      const at = load(`${SIBLING}/${format}`);
      const input = { ...at.input, repoFiles: at.input.repoFiles.filter((path) => path !== UI) };
      expect(plannedWithSiblings({ ...at, input }), format).toEqual(["corp-ui", "left-pad"]);
    }
  });

  it("is looked up when the pull request adds the sibling itself", () => {
    // Otherwise a planted directory named like a package would skip D01 for that package.
    for (const format of NPM_FORMATS) {
      const at = load(`${SIBLING}/${format}`);
      const planted = withManifest(at, {
        path: UI,
        base: null,
        head: '{\n  "name": "corp-ui",\n  "version": "1.2.3"\n}\n',
      });
      expect(plannedWithSiblings(planted), format).toEqual(["corp-ui", "left-pad"]);
    }
  });

  it("is looked up when the pull request renames a member to the declared name, and withheld when it edits one", () => {
    const manifest = (name: string, version: string) => `{\n  "name": "${name}",\n  "version": "${version}"\n}\n`;
    for (const format of NPM_FORMATS) {
      const at = load(`${SIBLING}/${format}`);
      const edited = (base: string, head: string) => plannedWithSiblings(withManifest(at, { path: UI, base, head }));
      expect(edited(manifest("corp-old", "1.2.3"), manifest("corp-ui", "1.2.3")), format).toEqual([
        "corp-ui",
        "left-pad",
      ]);
      expect(edited(manifest("corp-ui", "1.2.3"), manifest("corp-new", "1.2.3")), format).toEqual([
        "corp-ui",
        "left-pad",
      ]);
      expect(edited(manifest("corp-ui", "1.2.3"), manifest("corp-ui", "1.2.4")), format).toEqual(["left-pad"]);
      expect(edited(manifest("corp-ui", "1.2.3"), manifest("corp-ui", "0.0.1")), format).toEqual([
        "corp-ui",
        "left-pad",
      ]);
    }
  });

  it("is looked up when the sibling's version is outside the declared range, or the range is not a plain one", () => {
    for (const spec of ["^9.0.0", "1.x || >=2", "latest", "npm:corp-ui@^1.0.0"]) {
      const at = load(`${SIBLING}/npm`, (_side, path, text) =>
        path.startsWith("package") ? text.replace('"corp-ui": "^1.0.0"', `"corp-ui": "${spec}"`) : text,
      );
      expect(plannedWithSiblings(at), spec).toEqual(["corp-ui", "left-pad"]);
    }
  });

  it("is looked up when the merge-base lockfile did not list the member or the sibling", () => {
    const cases: Array<[string, string, string, string]> = [
      ["npm", "package-lock.json", '"packages/ui"', '"packages/zz"'],
      ["npm", "package-lock.json", '"packages/app"', '"packages/zz"'],
      ["pnpm", "pnpm-lock.yaml", "packages/ui:", "packages/zz:"],
      ["pnpm", "pnpm-lock.yaml", "packages/app:", "packages/zz:"],
      ["yarn-berry", "yarn.lock", "@workspace:packages/ui", "@workspace:packages/zz"],
      ["yarn-berry", "yarn.lock", "@workspace:packages/app", "@workspace:packages/zz"],
    ];
    for (const [format, lock, from, to] of cases) {
      // The npm keys, not the `resolved` of the links.
      const edit = format === "npm" ? swap(lock, `${from}: {`, `${to}: {`, "base") : swap(lock, from, to, "base");
      expect(plannedWithSiblings(load(`${SIBLING}/${format}`, edit)), `${format} ${from}`).toEqual([
        "corp-ui",
        "left-pad",
      ]);
    }
    const uv = load(`${SIBLING}/uv`, swap("uv.lock", '"packages/core"', '"packages/zz"', "base"));
    expect(plannedWithSiblings(uv)).toEqual(["corp-core", "idna"]);
  });

  it("is looked up when the lockfile also installs a copy from a registry, also one with no host or under its path", () => {
    const entry = (text: string, at: string, add: string) => text.replace(at, `${add}${at}`);
    const npm = (add: string) =>
      load(`${SIBLING}/npm`, (side, path, text) =>
        side === "head" && path === "package-lock.json" ? entry(text, '"node_modules/left-pad": {', add) : text,
      );
    for (const add of [
      '"node_modules/chalk/node_modules/corp-ui": { "version": "1.0.0" },',
      '"node_modules/chalk/node_modules/corp-ui": { "version": "1.0.0", "resolved": "https://registry.npmjs.org/corp-ui/-/corp-ui-1.0.0.tgz" },',
      '"node_modules/chalk/node_modules/corp-ui": { "name": "other", "version": "1.0.0" },',
      '"node_modules/chalk/node_modules/kit": { "name": "corp-ui", "version": "1.0.0" },',
    ]) {
      expect(plannedWithSiblings(npm(add)), add).toEqual(["corp-ui", "left-pad"]);
    }
    const pnpm = load(`${SIBLING}/pnpm`, (side, path, text) =>
      side === "head" && path === "pnpm-lock.yaml"
        ? entry(text, "  left-pad@1.3.0:\n    res", "  corp-ui@1.0.0:\n    resolution: {integrity: sha512-AA==}\n\n")
        : text,
    );
    expect(plannedWithSiblings(pnpm)).toEqual(["corp-ui", "left-pad"]);
    const berry = load(`${SIBLING}/yarn-berry`, (side, path, text) =>
      side === "head" && path === "yarn.lock"
        ? `${text}\n"corp-ui@npm:^0.9.0":\n  version: 0.9.0\n  resolution: "corp-ui@npm:0.9.0"\n  linkType: hard\n`
        : text,
    );
    expect(plannedWithSiblings(berry)).toEqual(["corp-ui", "left-pad"]);
  });

  it("is looked up when another lockfile beside the root one is not read, or a nearer one was planted", () => {
    const at = load(`${SIBLING}/npm`);
    const input = { ...at.input, repoFiles: [...at.input.repoFiles, "yarn.lock"] };
    expect(plannedWithSiblings({ ...at, input })).toEqual(["corp-ui", "left-pad"]);
    // A second lockfile of the pull request's own, in the member, that links the same directory.
    const nearer = withManifest(at, {
      path: "packages/app/package-lock.json",
      base: null,
      head: '{\n  "lockfileVersion": 3,\n  "packages": {\n    "": { "dependencies": { "chalk": "^5.3.0", "corp-ui": "^1.0.0", "left-pad": "^1.3.0" } },\n    "../ui": { "version": "1.2.3" },\n    "node_modules/corp-ui": { "resolved": "../ui", "link": true }\n  }\n}\n',
    });
    expect(plannedWithSiblings(nearer)).toEqual(["corp-ui", "left-pad"]);
  });

  it("is looked up for a package outside the workspace, and D01 names only that one", () => {
    for (const format of NPM_FORMATS) {
      const at = withManifest(load(`${SIBLING}/${format}`), {
        path: "tools/x/package.json",
        base: null,
        head: '{\n  "name": "x",\n  "dependencies": {\n    "corp-ui": "^1.0.0"\n  }\n}\n',
      });
      expect(plannedWithSiblings(at), format).toEqual(["corp-ui", "left-pad"]);
      expect(d01(at), format).toEqual([
        [APP, "left-pad"],
        ["tools/x/package.json", "corp-ui"],
      ]);
    }
  });

  it("asks for no manifest in a change that adds no linked package", () => {
    expect(plan(dependencyCase("lookups-private-transitive"))).not.toHaveProperty("siblingManifests");
    const settings = resolveDependencySettings({ input: "auto" });
    const { input } = load(`${SIBLING}/npm`);
    const diff = parseUnifiedDiff((input.diff as { text: string }).text);
    expect(planDependencyLookups(diff, input.dependencySources as TestSources, input.repoFiles, settings)).toEqual({
      planned: [],
      overCap: 0,
    });
  });
});

describe("workspaceLinks", () => {
  const read = (lockPath: string, lock: ReturnType<typeof parseYarnLock>) => {
    if (lock === null) throw new Error("the lockfile did not parse");
    const { members, links, copies } = workspaceLinks(lockPath, lock);
    return { members: [...members], links: [...links].map(([name, dirs]) => [name, [...dirs]]), copies: [...copies] };
  };

  it("reads pnpm links relative to their importer, in lockfile versions 5 and 9", () => {
    const v5 =
      "lockfileVersion: 5.4\n\nimporters:\n\n  packages/app:\n    specifiers:\n      ui: ^1.0.0\n    dependencies:\n      ui: link:../ui\n\n  packages/ui:\n    specifiers: {}\n";
    const v9 =
      "lockfileVersion: '9.0'\n\nimporters:\n\n  packages/app:\n    devDependencies:\n      ui:\n        specifier: ^1.0.0\n        version: link:../ui\n\n  packages/ui: {}\n";
    for (const text of [v5, v9]) {
      expect(read("web/pnpm-lock.yaml", parsePnpmLock(text))).toEqual({
        members: ["web", "web/packages/app", "web/packages/ui"],
        links: [["ui", ["web/packages/ui"]]],
        copies: [],
      });
    }
  });

  it("reads a berry workspace behind a virtual locator, and counts a link it cannot place as another copy", () => {
    const entry = (header: string, resolution: string) =>
      `"${header}":\n  version: 0.0.0-use.local\n  resolution: "${resolution}"\n  linkType: soft\n\n`;
    const text = `__metadata:\n  version: 8\n\n${entry("ui@workspace:packages/ui", "ui@workspace:packages/ui")}${entry(
      "ui@virtual:ab#workspace:packages/ui",
      "ui@virtual:ab#workspace:packages/ui",
    )}${entry("out@link:../out::locator=x", "out@link:../out::locator=x")}`;
    expect(read("yarn.lock", parseYarnLock(text))).toEqual({
      members: ["", "packages/ui"],
      links: [["ui", ["packages/ui"]]],
      copies: ["out"],
    });
    const npm =
      '{"lockfileVersion":3,"packages":{"node_modules/up":{"resolved":"../up","link":true},"node_modules/no":{"link":true}}}';
    expect(read("package-lock.json", parseNpmLock(npm)).copies).toEqual(["up", "no"]);
  });
});

describe("inPlainRange and siblingDirectory", () => {
  it("is certain about exact, caret, tilde and at-least ranges of plain versions only", () => {
    const yes = [
      ["1.2.3", "1.2.3"],
      ["1.2.3", "^1.0.0"],
      ["1.2.3", "~1.2.0"],
      ["1.2.3", ">=1.0.0"],
      ["2.0.0", ">=1.9.9"],
      ["0.3.4", "^0.3.1"],
      ["0.0.3", "^0.0.3"],
      ["1.2.3", "*"],
      ["1.2.3", ""],
      ["1.0.0-beta.1", "1.0.0-beta.1"],
      ["1.0.0-beta.1", "^1.0.0-beta.1"],
    ];
    const no = [
      ["2.0.0", "^1.0.0"],
      ["1.0.0", "^1.0.1"],
      ["0.4.0", "^0.3.1"],
      ["0.0.4", "^0.0.3"],
      ["1.3.0", "~1.2.0"],
      ["0.9.0", ">=1.0.0"],
      ["1.0.0-beta.1", "*"],
      ["1.0.0-beta.2", "^1.0.0-beta.1"],
      ["1.2.3", "1.x"],
      ["1.2.3", "latest"],
      ["1.2.3", "^1"],
      ["", "*"],
      ["", ""],
      ["01.2.3", "*"],
      ["99999999999999999999.0.0", "*"],
    ];
    for (const [version, spec] of yes)
      expect(inPlainRange(version as string, spec as string), `${version} ${spec}`).toBe(true);
    for (const [version, spec] of no)
      expect(inPlainRange(version as string, spec as string), `${version} ${spec}`).toBe(false);
  });

  it("resolves a link inside the repository and refuses one that leaves it", () => {
    expect(siblingDirectory("", "packages/ui")).toBe("packages/ui");
    expect(siblingDirectory("packages/app", "../ui/")).toBe("packages/ui");
    expect(siblingDirectory("web", "./packages/./ui")).toBe("web/packages/ui");
    expect(siblingDirectory("web", ".")).toBe("web");
    for (const bad of ["../../x", "/abs", "C:\\x", "a\\b", "", "file:../x"]) {
      expect(siblingDirectory("web", bad), bad).toBeNull();
    }
  });
});

describe("the target of an alias", () => {
  it("is withheld when a yarn classic or npm v1 lockfile resolves it from the private host", () => {
    for (const format of ["classic", "npm-v1"]) {
      const at = load(`lookups-yarn-alias/${format}`);
      for (const layers of LAYERS) {
        expect(names(plan(at.input, layers)), format).toEqual(["left-pad"]);
        expect(d01(at, layers), format).toEqual([["package.json", "left-pad"]]);
      }
    }
  });

  it("is looked up when the lockfile resolves it from the public registry", () => {
    for (const [format, file] of [
      ["classic", "yarn.lock"],
      ["npm-v1", "package-lock.json"],
    ] as const) {
      const at = load(
        `lookups-yarn-alias/${format}`,
        swap(file, `https://${HOST}/api/npm/npm/`, "https://registry.npmjs.org/", "head"),
      );
      expect(names(plan(at.input)), format).toEqual(["corp-bar", "left-pad"]);
    }
  });

  it("is withheld in yarn berry when an entry under another name resolves it off the registry", () => {
    expect(names(plan(load("lookups-yarn-alias/berry").input))).toEqual(["left-pad"]);
  });

  it("is still looked up in yarn berry when its resolution names no host (docs/LIMITS.md)", () => {
    const berry = `__metadata:\n  version: 8\n\n"ui-kit@npm:corp-bar@^1.0.0":\n  version: 1.0.0\n  resolution: "corp-bar@npm:1.0.0"\n  linkType: hard\n`;
    const at = load("lookups-yarn-alias/classic", (side, path, text) =>
      path === "yarn.lock" && side === "head" ? berry : text,
    );
    expect(names(plan(at.input))).toEqual(["corp-bar", "left-pad"]);
  });

  it("keeps the alias itself withheld too, and reports the package the entry installs", () => {
    // `ui-kit` declared directly beside the private entry: withheld before, so still withheld.
    const at = load("lookups-yarn-alias/classic", (_side, path, text) =>
      path === "package.json" ? text.replace("npm:corp-bar@^1.0.0", "^1.0.0") : text,
    );
    expect(names(plan(at.input))).toEqual(["left-pad"]);
    const report = run({ ...load("lookups-yarn-alias/classic").input, dependencySettings: NO_HOST });
    expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.name])).toEqual([["D05", "yarn.lock", "corp-bar"]]);
  });

  it("is read from the header in yarn classic, the resolution in berry and the version in package-lock v1", () => {
    const named = (lock: ReturnType<typeof parseYarnLock>) => lock?.entries.map((e) => [e.name, e.aliases]);
    expect(
      named(parseYarnLock('# yarn lockfile v1\n\n"b@^1", "a@npm:b@^1", "c@npm:b@^1.0":\n  version "1"\n')),
    ).toEqual([["b", ["a", "c"]]]);
    expect(named(parseYarnLock('# yarn lockfile v1\n\n"a@npm:@s/b@^1":\n  version "1"\n'))).toEqual([["@s/b", ["a"]]]);
    expect(
      named(parseYarnLock('__metadata:\n  version: 8\n\n"a@npm:b@^1, b@npm:^1":\n  resolution: "b@npm:1.0.0"\n')),
    ).toEqual([["b", ["a"]]]);
    expect(
      named(
        parseNpmLock('{"lockfileVersion":1,"dependencies":{"a":{"version":"npm:@s/b@1.0.0"},"c":{"version":"1.0.0"}}}'),
      ),
    ).toEqual([
      ["@s/b", ["a"]],
      ["c", undefined],
    ]);
  });
});
