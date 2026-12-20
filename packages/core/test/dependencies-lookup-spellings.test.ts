import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import type { DependencyLookupResult, PlannedLookup } from "../src/dependencies/lookup.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSourceSide, TestSources } from "../src/testSources.js";
import { dependencyCase, run, sideFiles } from "./dependencies-helpers.js";
import { FIXTURES } from "./helpers.js";

// Two spellings that kept an added public package out of the registry lookups (D01 to D03): a direct URL of a file on
// the public registry, and yarn berry's `npm:` range. The name looked up is the one the install asks the public registry
// for, so a pull request cannot pick a spelling that hides a package, and a key that is only a local alias stays in the
// job.

const HOST = "npm.corp.example";
const WITH_HOST: DependencySettingsLayers = { input: "lookup", allowedHosts: [HOST] };
const NO_HOST: DependencySettingsLayers = { input: "lookup" };
const REGISTRY = "https://registry.npmjs.org";
const FILES = "https://files.pythonhosted.org/packages/aa/bb/cc";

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

const siblingsOf = (name: string): TestSourceSide => ({
  files: sideFiles(`${FIXTURES}dependencies/${name}/siblings`),
  dropped: [],
});

/** The dependency signals of a run where the registry answers `answer` for every planned package; schema-validated. */
function signals(
  input: CheckInput,
  layers: DependencySettingsLayers = WITH_HOST,
  siblings?: TestSourceSide,
  answer: (planned: PlannedLookup) => Partial<DependencyLookupResult> = () => ({}),
) {
  const results = (plan(input, layers, siblings)?.planned ?? []).map(
    (planned): DependencyLookupResult => ({ ...planned, outcome: "not-found", ...answer(planned) }),
  );
  const report = run({
    ...input,
    dependencySettings: layers,
    dependencyLookups: { headTime: Date.UTC(2026, 10, 8), results, siblings },
  });
  expect(report.dependencies?.lookups).toBe("done");
  expect(report.dependencies?.unread).toBeUndefined();
  return report.dependencies?.signals ?? [];
}

/** A change that edits `path` from `base` to `head`, with the other files (untouched, or changed beside it) at HEAD. */
function edit(
  path: string,
  base: string,
  head: string,
  locks: Record<string, string> = {},
  touched: string[] = Object.keys(locks),
): CheckInput {
  const section = (at: string) => `diff --git a/${at} b/${at}\n--- a/${at}\n+++ b/${at}\n@@ -1 +1 @@\n-a\n+b\n`;
  const at = (text: string) => [
    { path, text },
    ...Object.entries(locks).map(([lock, body]) => ({ path: lock, text: body })),
  ];
  return {
    ...dependencyCase("lookups-registry-url/npm"),
    diff: { text: [path, ...touched].map(section).join("") },
    repoFiles: [path, ...Object.keys(locks)],
    dependencySources: { base: { files: at(base), dropped: [] }, head: { files: at(head), dropped: [] } },
  };
}

const manifest = (members: Record<string, unknown>) => JSON.stringify({ name: "demo", version: "1.0.0", ...members });
/** A package.json change that adds dependencies, with the lockfiles given beside it. */
const adds = (deps: Record<string, string>, locks: Record<string, string> = {}) =>
  edit("package.json", manifest({}), manifest({ dependencies: deps }), locks);

const BERRY = `__metadata:\n  version: 8\n\n"demo@workspace:.":\n  version: 0.0.0-use.local\n  resolution: "demo@workspace:."\n  linkType: soft\n`;
const CLASSIC = `# yarn lockfile v1\n\n\nchalk@^5.3.0:\n  version "5.3.0"\n  resolved "${REGISTRY}/chalk/-/chalk-5.3.0.tgz#01"\n`;
const PACKAGE_LOCK = `{"lockfileVersion":3,"packages":{"":{}}}`;
const pnpmLock = (...packages: string[]) =>
  `lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\npackages:\n${packages.map((key) => `\n  ${key}:\n    resolution: {integrity: sha512-AA==}\n`).join("")}`;

describe("a direct URL of a file on the public registry", () => {
  it("is looked up by the package the URL names, never by a key that differs, a scoped or a private one", () => {
    for (const layers of [WITH_HOST, NO_HOST]) {
      const npm = dependencyCase("lookups-registry-url/npm");
      // `corp-utils` is on the private host, `@corp/kit` is scoped, and `corp-alias` is the key of `fresh-target`.
      expect(names(plan(npm, layers))).toEqual(["fresh-pkg", "fresh-target"]);
      const found = signals(npm, layers);
      expect(found.filter((s) => s.id === "D01").map((s) => [s.path, s.name])).toEqual([
        ["package.json", "fresh-target"],
        ["package.json", "fresh-pkg"],
      ]);
      expect(found.some((s) => s.id === "D05")).toBe(layers === NO_HOST);
      expect(JSON.stringify(found)).not.toContain("https:");
    }
  });

  it("is looked up for PyPI by the project of the file name, in pyproject.toml, uv sources and requirements files", () => {
    const allowed: DependencySettingsLayers = { input: "lookup", allowedHosts: ["pypi.corp.example"] };
    for (const layers of [allowed, NO_HOST]) {
      const uv = dependencyCase("lookups-registry-url/uv");
      expect(names(plan(uv, layers))).toEqual(["fresh-py", "fresh-source"]);
      const requirements = dependencyCase("lookups-registry-url/pip");
      expect(names(plan(requirements, layers))).toEqual(["fresh-py", "fresh-target"]);
      const found = signals(requirements, layers).filter((s) => s.id === "D01");
      // The finding names the package the URL is of, also for a bare URL, which declares no name.
      expect(found.map((s) => [s.line, s.name])).toEqual([
        [3, "fresh-py"],
        [4, "fresh-target"],
      ]);
    }
  });

  /** The planned names, and whether D05 reports the URL, with lookups on and in the default mode. */
  const judged = (input: CheckInput) => {
    const d05 = (layers: DependencySettingsLayers) => signals(input, layers).some((s) => s.id === "D05");
    const auto = run({ ...input, dependencySettings: { allowedHosts: [HOST] } });
    expect(auto.dependencies?.signals.some((s) => s.id === "D05")).toBe(d05(WITH_HOST));
    return d05(WITH_HOST) ? "D05" : names(plan(input)).join(" ");
  };
  const pyproject = (dep: string) =>
    edit(
      "pyproject.toml",
      `[project]\nname = "demo"\n`,
      `[project]\nname = "demo"\ndependencies = [${JSON.stringify(dep)}]\n`,
    );
  const uvSource = (url: string) =>
    edit(
      "pyproject.toml",
      `[project]\nname = "demo"\n`,
      `[project]\nname = "demo"\n\n[tool.uv.sources]\nevil = { url = ${JSON.stringify(url)} }\n`,
    );
  const requirement = (line: string) => edit("requirements.txt", "", `${line}\n`);

  it("is looked up by its package when it is plain, and D05 when it is spelled in any other way", () => {
    const cases: Array<[string, string]> = [
      [`${REGISTRY}/evil/-/evil-1.0.0.tgz`, "evil"],
      [`  ${REGISTRY}/evil/-/evil-1.0.0.tgz#sha512-x  `, "evil"],
      ["HTTPS://REGISTRY.npmjs.org/evil/-/evil-1.0.0.tgz?a=/lodash/", "evil"],
      ["https://registry.yarnpkg.com/evil/-/evil-1.0.0%2Bb.tgz", "evil"],
      [`${REGISTRY}/evil/1.0.0`, "evil"],
      [`${REGISTRY}/@corp/kit/-/kit-1.0.0.tgz`, ""],
      [`${REGISTRY}/@corp%2fkit/-/kit-1.0.0.tgz`, ""],
      [`${REGISTRY}/%40corp%2Fkit/-/kit-1.0.0.tgz`, ""],
      // The registry serves `evil` for this one as it is written, and a URL client asks for `lodash`.
      [`${REGISTRY}/lodash//../evil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}//evil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/lodash/../evil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/lodash/%2E%2e/evil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/lodash%2f..%2fevil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/lodash%2f%2fevil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/./evil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/%65vil/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil%/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil/-/%ff/../evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil\\-\\evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}\\evil\\-\\evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/ev\til/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil\u0000/-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil /-/evil-1.0.0.tgz`, "D05"],
      [`${REGISTRY}/evil/-/evil-1.0.0.tgz#\u00a0`, "evil"], // Trimmed with the spec.
      [`${REGISTRY}/evil/-/evil-1.0.0.tgz#\u00a0x`, "D05"],
      [`${REGISTRY}/`, "D05"],
      [REGISTRY, "D05"],
      ["http://registry.npmjs.org/evil/-/evil-1.0.0.tgz", "D05"],
      ["https://u:p@registry.npmjs.org/evil/-/evil-1.0.0.tgz", "D05"],
      ["https://registry.npmjs.org:8443/evil/-/evil-1.0.0.tgz", "D05"],
      ["https://registry.npmjs.org.corp.example/evil/-/evil-1.0.0.tgz", "D05"],
      // An allowed private host: neither. PyPI's host is not npm's registry.
      [`https://${HOST}/evil/-/evil-1.0.0.tgz`, ""],
      [`${FILES}/evil-1.0.0.tar.gz`, "D05"],
    ];
    for (const [spec, expected] of cases) {
      const input = adds({ "corp-key": spec }, { "package-lock.json": PACKAGE_LOCK });
      expect(judged(input), JSON.stringify(spec)).toBe(expected);
    }
  });

  it("reads a PyPI project from a wheel's or an sdist's file name", () => {
    const cases: Array<[string, string]> = [
      [`${FILES}/evil_pkg-1.0.0-cp312-cp312-manylinux_2_17_x86_64.whl`, "evil-pkg"],
      [`${FILES}/evil_pkg-1.0.0.tar.gz#sha256=00`, "evil-pkg"],
      [`${FILES}/Evil.Pkg-1.0.0.zip`, "evil-pkg"],
      [`${FILES}/evil-pkg-1%212.0.tar.bz2`, "evil-pkg"],
      [`${FILES}/evil-1.0.tar.lz`, "evil"],
      [`${FILES}/evil-1.0.tar.zst`, "evil"],
      [`${FILES}/evil-1.0.tar`, "evil"],
      // A project `requests-2` must not pass for `requests`.
      [`${FILES}/requests-2-1.0.tar.gz`, "requests-2"],
      [`${FILES}/requests-2-v1.0.tar.gz`, "requests-2"],
      [`${FILES}/evil-1.0-beta.tar.gz`, "evil"],
      [`${FILES}/evil-dev.tar.gz`, "evil"],
      ["https://pypi.org/packages/source/e/evil/evil-1.0.tar.gz", "evil"],
      ["https://pypi.org/simple/evil", ""],
      [`${FILES}/evil.tar.gz`, ""],
      [`${FILES}/-1.0.tar.gz`, ""],
      [`${FILES}/evil-1.0.txt`, ""],
      [`${REGISTRY}/evil/-/evil-1.0.0.tgz`, "D05"],
      [`${FILES}/%65vil-1.0.tar.gz`, "D05"],
      ["https://files.pythonhosted.org", "D05"],
      ["https://pypi.corp.example/evil-1.0.tar.gz", "D05"],
    ];
    for (const [url, expected] of cases) {
      expect(judged(requirement(`corp-key @ ${url}`)), url).toBe(expected);
      expect(judged(requirement(url)), url).toBe(expected);
      expect(judged(pyproject(`corp-key @ ${url}`)), url).toBe(expected);
      expect(judged(uvSource(url)), url).toBe(expected);
    }
  });

  it("ends a Python URL where every tool does, whatever its environment marker", () => {
    const url = `${FILES}/evil-1.0.tar.gz`;
    for (const end of ["", `;os_name!="a"`, ` ;os_name!="a"`, `; os_name != "a/b"`, ` ; os_name != "a/b"`]) {
      expect(judged(requirement(`evil @ ${url}${end}`)), end).toBe("evil");
      expect(judged(requirement(`${url}${end}`)), end).toBe("evil");
      expect(judged(pyproject(`evil @ ${url}${end}`)), end).toBe("evil");
    }
    // A marker is no part of the spec, so a change of it is no change of the source.
    const deps = (text: string) => `[project]\ndependencies = ["${text}"]\n`;
    const marked = edit(
      "pyproject.toml",
      deps(`evil @ ${url} ; os_name == 'a'`),
      deps(`evil @ ${url} ; os_name == 'b'`),
    );
    expect(run(marked).dependencies?.checked).toBe(0);
  });

  it("is D05 when a Python URL can be read as another host or file, in every file and mode", () => {
    const hostile = [
      // pip takes what follows the `@` for the host.
      ...[";", "\u00a0", "\f", "\ufeff", "\n", "\v", "\u2003", "\\", "\u0000"].map(
        (c) => `https://files.pythonhosted.org${c}@files.example/evil-1.0.tar.gz`,
      ),
      // files.pythonhosted.org serves the path before a NUL.
      `${FILES}/evil-1.0.tar.gz%00/requests-2.31.0.tar.gz`,
      `${FILES}/evil-1.0.tar.gz\u0000/requests-2.31.0.tar.gz`,
      `${FILES}/evil-1.0.tar.gz%00\\..\\..\\x/requests-2.31.0.tar.gz`,
      // A client drops what stands before the `..`.
      "https://files.pythonhosted.org/;/../packages/aa/bb/cc/evil-1.0.tar.gz",
      "https://files.pythonhosted.org/;\u00a0/../packages/aa/bb/cc/evil-1.0.tar.gz",
      "https://files.pythonhosted.org/;\f/../packages/aa/bb/cc/evil-1.0.tar.gz",
      `${FILES}/requests-1.0.tar.gz;/../evil-1.0.tar.gz`,
      `${FILES}/requests-1.0.tar.gz;\t/../evil-1.0.tar.gz`,
      `${FILES}/evil-1.0.tar.gz;os_name!="/requests-1.0.tar.gz#"`,
      `${FILES}/x/../evil-1.0.tar.gz`,
    ];
    for (const url of hostile) {
      expect(judged(pyproject(`evil @ ${url}`)), JSON.stringify(url)).toBe("D05");
      expect(judged(uvSource(url)), JSON.stringify(url)).toBe("D05");
      if (url.includes("\n")) continue;
      expect(judged(requirement(`evil @ ${url}`)), JSON.stringify(url)).toBe("D05");
      expect(judged(requirement(url)), JSON.stringify(url)).toBe("D05");
    }
    // pip quotes a space in a bare URL and goes on reading; a uv source has no marker, so a `; ` is in its URL.
    expect(judged(requirement(`${FILES}/requests-1.0.tar.gz /../evil-1.0.tar.gz`))).toBe("D05");
    expect(judged(uvSource(`${FILES}/requests-1.0.tar.gz; /../evil-1.0.tar.gz`))).toBe("D05");
    expect(judged(uvSource("https://files.pythonhosted.org/; /../packages/aa/bb/evil-1.0.tar.gz"))).toBe("D05");
  });

  // Three runs over files of 16 MB: 4 to 7 s alone, but 34 to 63 s with coverage on a CI runner. Time grows linearly.
  it("is D05 when it is longer than any real one, and costs no more than its length", { timeout: 300_000 }, () => {
    const long = `a/`.repeat(8_000_000);
    expect(judged(requirement(`https://files.pythonhosted.org/packages/${long}evil-1.0.tar.gz`))).toBe("D05");
    expect(judged(requirement(`${FILES}/${"a".repeat(16_000_000)}-1.0.tar.gz`))).toBe("D05");
    expect(judged(adds({ key: `${REGISTRY}/evil/${long}evil-1.0.0.tgz` }, { "package-lock.json": PACKAGE_LOCK }))).toBe(
      "D05",
    );
  });

  it("must be plain on a public host that the allowed list names too", () => {
    const layers: DependencySettingsLayers = { input: "lookup", allowedHosts: ["registry.npmjs.org"] };
    const at = (spec: string) => signals(adds({ key: spec }, { "package-lock.json": PACKAGE_LOCK }), layers);
    expect(at(`${REGISTRY}/lodash//../evil/-/evil-1.0.0.tgz`).map((s) => s.id)).toContain("D05");
    expect(at(`${REGISTRY}/evil/-/evil-1.0.0.tgz`).map((s) => s.id)).not.toContain("D05");
  });

  it("sees a change behind a `;` in the URL of a dependency that was there", () => {
    const deps = (url: string) => `[project]\ndependencies = ["evil @ ${url}"]\n`;
    const before = `${FILES}/evil-1.0.tar.gz`;
    const change = edit("pyproject.toml", deps(before), deps(`${before};/../other-1.0.tar.gz`));
    expect(judged(change)).toBe("D05");
    const moved = edit(
      "pyproject.toml",
      deps("https://files.pythonhosted.org;@a.example/x.whl"),
      deps("https://files.pythonhosted.org;@b.example/x.whl"),
    );
    expect(judged(moved)).toBe("D05");
  });

  it("blocks only the dependency that asks the public registry, not a private one of the same name", () => {
    const private1 = `{"lockfileVersion":3,"packages":{"":{"dependencies":{"corp-utils":"^1.0.0","x":"${REGISTRY}/corp-utils/-/corp-utils-1.0.0.tgz"}},"node_modules/corp-utils":{"version":"1.0.0","resolved":"https://${HOST}/corp-utils/-/corp-utils-1.0.0.tgz"}}}`;
    const input = adds(
      { "corp-utils": "^1.0.0", x: `${REGISTRY}/corp-utils/-/corp-utils-1.0.0.tgz` },
      { "package-lock.json": private1 },
    );
    expect(signals(input).map((s) => [s.id, s.name])).toEqual([["D01", "corp-utils"]]);
    // That is the package `x` installs: the private `corp-utils` alone gives no finding.
    expect(signals(adds({ "corp-utils": "^1.0.0" }, { "package-lock.json": private1 }))).toEqual([]);
  });

  it("is looked up even when the lockfile also resolves that package privately, and not while D04 blocks", () => {
    const spec = { "corp-key": `${REGISTRY}/evil/-/evil-1.0.0.tgz` };
    const planted = `{"lockfileVersion":3,"packages":{"":{},"node_modules/a/node_modules/evil":{"resolved":"https://${HOST}/evil/-/evil-1.0.0.tgz"}}}`;
    expect(names(plan(adds(spec, { "package-lock.json": planted })))).toEqual(["evil"]);
    // The same private entry keeps the plain spec in the job.
    expect(names(plan(adds({ evil: "^1.0.0" }, { "package-lock.json": planted })))).toEqual([]);
    const untouched = edit(
      "package.json",
      manifest({}),
      manifest({ dependencies: spec }),
      { "yarn.lock": CLASSIC },
      [],
    );
    expect(names(plan(untouched))).toEqual([]);
  });

  it("is looked up as an added override's value, whose package is new to the tree", () => {
    const overrides = { minimist: `${REGISTRY}/evil/-/evil-1.0.0.tgz`, lodash: "4.17.21" };
    const input = edit("package.json", manifest({}), manifest({ overrides }), { "package-lock.json": PACKAGE_LOCK });
    expect(names(plan(input))).toEqual(["evil"]);
  });

  it("is never taken for a workspace package of the same name", () => {
    const member = "packages/app/pyproject.toml";
    const project = (dep: string) => `[project]\nname = "app"\nversion = "0.1.0"\ndependencies = [${dep}]\n`;
    const lock = `version = 1\n\n[manifest]\nmembers = ["app", "corp-core"]\n\n[[package]]\nname = "app"\nversion = "0.1.0"\nsource = { editable = "packages/app" }\n\n[[package]]\nname = "corp-core"\nversion = "0.3.0"\nsource = { editable = "packages/core" }\n`;
    const of = (dep: string) => {
      const input = edit(member, project(""), project(dep), { "uv.lock": lock });
      const siblings = {
        files: [{ path: "packages/core/pyproject.toml", text: `[project]\nname = "corp-core"\n` }],
        dropped: [],
      };
      return names(
        plan({ ...input, repoFiles: [...input.repoFiles, "packages/core/pyproject.toml"] }, WITH_HOST, siblings),
      );
    };
    expect(of(`"corp-core"`), "control: the link is proven").toEqual([]);
    expect(of(`"corp-core @ ${FILES}/corp_core-9.0.0.tar.gz"`)).toEqual(["corp-core"]);
  });
});

describe("an npm: spec with no package name", () => {
  it("is a range, a version or a tag of the dependency itself in a yarn berry workspace", () => {
    const berry = dependencyCase("lookups-npm-range/yarn-berry");
    const siblings = siblingsOf("lookups-npm-range/yarn-berry");
    // `corp-ui` is a package of the workspace, which `npm:^1.0.0` links as a plain `^1.0.0` does.
    expect(plan(berry)?.siblingManifests).toEqual(["packages/ui/package.json"]);
    expect(names(plan(berry, WITH_HOST, siblings))).toEqual(["fresh-range", "fresh-tag", "fresh-version"]);
    expect(
      signals(berry, WITH_HOST, siblings)
        .filter((s) => s.id === "D01")
        .map((s) => s.name),
    ).toEqual(["fresh-range", "fresh-tag", "fresh-version"]);
  });

  it("names a package to npm and yarn classic, so the key, a local alias, stays in the job", () => {
    // npm installs packages that are really called `1.0.0` and `latest` (both exist on registry.npmjs.org).
    const npm = dependencyCase("lookups-npm-range/npm");
    expect(names(plan(npm))).toEqual(["1.0.0", "latest"]);
    expect(signals(npm).filter((s) => s.id === "D01")).toHaveLength(2);
    const classic = adds({ "corp-tag": "npm:latest", "corp-version": "npm:1.0.0" }, { "yarn.lock": CLASSIC });
    expect(names(plan(classic))).toEqual(["1.0.0", "latest"]);
  });

  it("is a package called by the version or the dependency to pnpm, whatever its lockfile says it installed", () => {
    // pnpm 10 reads `npm:1.0.0` as the package `1.0.0`; later versions read a range or version of the dependency. The
    // pull request writes the lockfile, so nothing in it picks the reading.
    const pnpm = dependencyCase("lookups-npm-range/pnpm");
    expect(names(plan(pnpm))).toEqual(["1.0.0", "2.0.0", "fresh-alias", "fresh-range", "fresh-version"]);
    const entries = [
      ["1.0.0@0.0.1"],
      ["key@1.0.0"],
      ["1.0.0@0.0.1", "key@1.0.0"],
      ["1.0.0@0.0.1", `"\\x6bey@1.0.0"`],
      ["1.0.0@0.0.1", "key@1.0.0:\n    name: lodash\n  x@1.0.0"],
    ];
    for (const packages of entries) {
      const at = adds({ key: "npm:1.0.0" }, { "pnpm-lock.yaml": pnpmLock(...packages) });
      expect(names(plan(at)), packages.join(" ")).toEqual(["1.0.0", "key"]);
    }
    const tag = adds({ "corp-tag": "npm:latest" }, { "pnpm-lock.yaml": pnpmLock("latest@0.2.0") });
    expect(names(plan(tag))).toEqual(["latest"]);
  });

  it("is read by each form under each lockfile, and beside two lockfiles by both", () => {
    const berry = { "yarn.lock": BERRY };
    const npm = { "package-lock.json": PACKAGE_LOCK };
    const cases: Array<[string, string[], string[]]> = [
      // The spec of `key`, what yarn berry asks for, and what npm asks for.
      ["npm:^1.0.0", ["key"], ["key"]],
      ["npm:>=1 <2 || 3", ["key"], ["key"]],
      ["npm: ^1.0.0", ["key"], ["key"]],
      ["npm:*", ["key"], ["key"]],
      ["npm:", ["key"], ["key"]],
      ["npm:~1.2", ["key"], ["key"]],
      ["NPM:1.0.0", ["key"], ["1.0.0"]],
      ["npm:1.0.0-beta.1", ["key"], ["1.0.0-beta.1"]],
      ["npm:1.x", ["key"], ["1.x"]],
      ["npm:v2", ["key"], ["v2"]],
      ["npm:next", ["key"], ["next"]],
      ["npm:bar", ["key"], ["bar"]],
      ["npm:bar@^1", ["bar"], ["bar"]],
      ["npm:bar@", ["bar"], ["bar"]],
      ["npm:@s/bar", [], []],
      ["npm:@s/bar@^1", [], []],
    ];
    for (const [spec, asBerry, asNpm] of cases) {
      expect(names(plan(adds({ key: spec }, berry))), `berry ${spec}`).toEqual(asBerry);
      expect(names(plan(adds({ key: spec }, npm))), `npm ${spec}`).toEqual(asNpm);
      // A planted second lockfile cannot pick the reading: both names are looked up.
      const both = [...new Set([...asBerry, ...asNpm])].sort();
      expect(names(plan(adds({ key: spec }, { ...berry, ...npm }))), `both ${spec}`).toEqual(both);
    }
    expect(names(plan(adds({ "@corp/key": "npm:^1.0.0" }, berry)))).toEqual([]);
    // One name read both ways is one finding.
    expect(signals(adds({ bar: "npm:bar" }, { ...berry, ...npm })).filter((s) => s.id === "D01")).toHaveLength(1);
  });

  it("with no lockfile, looks a version up both ways, and a 404 counts only for the dependency", () => {
    const input = adds({ "fresh-pkg": "npm:1.0.0" });
    expect(names(plan(input))).toEqual(["1.0.0", "fresh-pkg"]);
    const d01 = (missing: string) =>
      signals(input, WITH_HOST, undefined, ({ name }) =>
        name === missing ? {} : { outcome: "found", firstPublished: 0, weeklyDownloads: 9_999 },
      );
    expect(d01("1.0.0")).toEqual([]);
    expect(d01("fresh-pkg").map((s) => [s.id, s.name])).toEqual([["D01", "fresh-pkg"]]);
    // A package called `1.0.0` that does exist is judged: npm would install it.
    const young = signals(input, WITH_HOST, undefined, ({ name }) => ({
      outcome: "found",
      firstPublished: name === "1.0.0" ? Date.UTC(2026, 10, 7) : 0,
      weeklyDownloads: 9_999,
    }));
    expect(young.map((s) => s.id)).toEqual(["D02"]);
    // A word is the documented alias form, so the key is not sent.
    expect(names(plan(adds({ "corp-alias": "npm:bar" })))).toEqual(["bar"]);
  });

  it("cannot be steered by a lockfile the pull request rewrites or adds", () => {
    const change = (
      spec: string,
      lock: { path: string; base: string | null; head: string },
      deps: Record<string, string> = { key: spec },
    ): CheckInput => {
      const input = adds(deps, { [lock.path]: lock.head });
      const head = (input.dependencySources as TestSources).head;
      const files = [
        { path: "package.json", text: manifest({}) },
        ...(lock.base === null ? [] : [{ path: lock.path, text: lock.base }]),
      ];
      const text = (input.diff as { text: string }).text;
      return {
        ...input,
        diff: { text: lock.base === null ? text.replace(`--- a/${lock.path}`, "--- /dev/null") : text },
        dependencySources: { base: { files, dropped: [] }, head },
      };
    };
    // One yarn.lock can be valid for both yarn versions, so one that turns into berry is read both ways. One that turns
    // into classic keeps the key, an alias there, in the job.
    const turned = (base: string, head: string) => names(plan(change("npm:bar", { path: "yarn.lock", base, head })));
    expect(turned(CLASSIC, BERRY)).toEqual(["bar", "key"]);
    expect(turned(BERRY, CLASSIC)).toEqual(["bar"]);
    // After such a move a version is most likely one of the dependency: that no package `4.17.21` exists is no finding.
    const moved = change("npm:4.17.21", { path: "yarn.lock", base: CLASSIC, head: BERRY });
    expect(names(plan(moved))).toEqual(["4.17.21", "key"]);
    expect(
      signals(moved, WITH_HOST, undefined, ({ name }) =>
        name === "key" ? { outcome: "found", firstPublished: 0, weeklyDownloads: 9_999 } : {},
      ).filter((s) => s.id === "D01"),
    ).toEqual([]);
    // A base copy that cannot be read is no proof either.
    expect(names(plan(change("npm:bar", { path: "yarn.lock", base: "?", head: BERRY })))).toEqual(["bar", "key"]);
    const added = (path: string, head: string) => names(plan(change("npm:1.0.0", { path, base: null, head })));
    expect(added("yarn.lock", BERRY)).toEqual(["1.0.0", "key"]);
    expect(added("pnpm-lock.yaml", pnpmLock("key@1.0.0"))).toEqual(["1.0.0", "key"]);
    expect(added("package-lock.json", PACKAGE_LOCK)).toEqual(["1.0.0"]);
  });

  it("is read by a workspace root lockfile that lists the member, not by one that does not", () => {
    const member = (root: string, body: string) =>
      names(
        plan(
          edit("packages/app/package.json", manifest({}), manifest({ dependencies: { key: "npm:bar" } }), {
            [root]: body,
          }),
        ),
      );
    const listed = `${BERRY}\n"app@workspace:packages/app":\n  version: 0.0.0-use.local\n  resolution: "app@workspace:packages/app"\n  linkType: soft\n`;
    expect(member("yarn.lock", listed)).toEqual(["key"]);
    expect(member("yarn.lock", BERRY)).toEqual(["bar"]);
    // Yarn classic records no members, so its lockfile above the manifest counts.
    expect(member("yarn.lock", CLASSIC)).toEqual(["bar"]);
    expect(member("package-lock.json", PACKAGE_LOCK)).toEqual(["bar"]);
  });

  it("reads an unreadable or unread yarn.lock as no lockfile", () => {
    const peers = (spec: string) =>
      edit(
        "package.json",
        manifest({}),
        manifest({ peerDependencies: { key: spec } }),
        { "yarn.lock": BERRY },
        [], // Untouched beside the manifest, so it is not read, and D04 does not judge a peer dependency.
      );
    expect(names(plan(peers("npm:^1.0.0")))).toEqual(["key"]);
    expect(names(plan(peers("npm:1.0.0")))).toEqual(["1.0.0", "key"]);
    expect(names(plan(peers("npm:bar")))).toEqual(["bar"]);
  });

  it("keeps the overridden names out: a range or version override is of a package already in the tree", () => {
    const resolutions = { lodash: "npm:4.17.21", minimist: "npm:^1.2.8", ms: "npm:latest", "a/qs": "npm:evil@^1" };
    const berry = edit("package.json", manifest({}), manifest({ resolutions }), { "yarn.lock": BERRY });
    expect(names(plan(berry))).toEqual(["evil"]);
    const npm = edit("package.json", manifest({}), manifest({ overrides: { lodash: "npm:4.17.21" } }), {
      "package-lock.json": PACKAGE_LOCK,
    });
    expect(names(plan(npm))).toEqual(["4.17.21"]);
  });
});
