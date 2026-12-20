import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { type DependencyLookupResult, planLookups } from "../src/dependencies/lookup.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import type { ManifestDependency } from "../src/dependencies/types.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSourceDropReason, TestSourceFile, TestSourceSide, TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// CORE-1248: a package the lockfile already installs from a private host (a transitive dependency) that the pull request
// now declares directly. fixtures/dependencies/lookups-private-transitive adds `corp-utils` to package.json and
// `corp-pyutils` to pyproject.toml, both resolved, unchanged, from npm.corp.example in package-lock.json and uv.lock, and
// the public `left-pad` and `idna`, new in both lockfiles. The private names must never be planned for a public lookup,
// whether or not the host is allowed, and must never produce D01; D05 still judges only new or moved sources.

const CASE = "lookups-private-transitive";
const HOST = "npm.corp.example";
const HEAD_TIME = Date.UTC(2026, 10, 8);
const PRIVATE_NAMES = ["corp-utils", "corp-pyutils"];

type Side = "base" | "head";

/** The case's check input, with each side's files passed through `edit` (path, text) first. */
function caseInput(
  extra: Partial<CheckInput> = {},
  edit?: (side: Side, path: string, text: string) => string,
): CheckInput {
  const input = dependencyCase(CASE, extra);
  if (edit === undefined) return input;
  const sources = input.dependencySources as TestSources;
  const side = (name: Side) => {
    const files = sources[name];
    if ("unavailable" in files) return files;
    return { ...files, files: files.files.map((file) => ({ ...file, text: edit(name, file.path, file.text) })) };
  };
  return { ...input, dependencySources: { base: side("base"), head: side("head") } };
}

/**
 * The case's change to the manifests `paths` alone (each side's files passed through `edit` first). A lockfile in
 * `repoFiles` beside one is untouched, so no side holds it, as node-io gathers it (`selectDependencyPaths`).
 */
function manifestsOnly(
  paths: readonly string[],
  options: { repoFiles?: string[]; edit?: (side: Side, path: string, text: string) => string } = {},
): CheckInput {
  const input = caseInput({}, options.edit);
  const sources = input.dependencySources as TestSources;
  const keep = (side: TestSourceSide): TestSourceSide =>
    "unavailable" in side ? side : { ...side, files: side.files.filter((file) => paths.includes(file.path)) };
  const text = (input.diff as { text: string }).text
    .split(/(?=^diff --git )/m)
    .filter((section) => paths.some((path) => section.startsWith(`diff --git a/${path} `)))
    .join("");
  return {
    ...input,
    diff: { text },
    repoFiles: options.repoFiles ?? input.repoFiles,
    dependencySources: { base: keep(sources.base), head: keep(sources.head) },
  };
}

function planned(input: CheckInput, layers: DependencySettingsLayers) {
  const diff = parseUnifiedDiff((input.diff as { text: string }).text);
  return planDependencyLookups(
    diff,
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings(layers),
  );
}

/** A registry that knows none of the names: every planned package is `not-found`. */
const NOT_FOUND: DependencyLookupResult[] = [
  { ecosystem: "npm", name: "corp-utils", outcome: "not-found" },
  { ecosystem: "npm", name: "left-pad", outcome: "not-found" },
  { ecosystem: "pypi", name: "corp-pyutils", outcome: "not-found" },
  { ecosystem: "pypi", name: "idna", outcome: "not-found" },
];

const WITH_HOST: DependencySettingsLayers = { input: "lookup", allowedHosts: [HOST] };
const NO_HOST: DependencySettingsLayers = { input: "lookup" };

const PUBLIC_ONLY = {
  planned: [
    { ecosystem: "npm", name: "left-pad" },
    { ecosystem: "pypi", name: "idna" },
  ],
  overCap: 0,
};

/** The ids, paths and names of a report's dependency signals. */
function signalsOf(input: CheckInput): Array<[string, string, string | undefined]> {
  return (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.path, s.name]);
}

const LEFT_PAD_ONLY = { planned: [{ ecosystem: "npm", name: "left-pad" }], overCap: 0 };

/** The case's HEAD package-lock.json as the root lockfile of a workspace with the member `packages/b`. */
const ROOT_LOCK = (
  (
    (dependencyCase(CASE).dependencySources as TestSources).head as { files: Array<{ path: string; text: string }> }
  ).files.find((f) => f.path === "package-lock.json") as { text: string }
).text.replace(
  `"": {`,
  `"packages/b": {
      "name": "b",
      "version": "1.0.0"
    },
    "": {`,
);

/**
 * A change that adds `deps` (`"name": "spec"`) to one section of each member's `packages/<name>/package.json`, in the
 * order given, beside the untouched root lockfile: its text, or the reason it was dropped.
 */
function workspaceInput(
  members: ReadonlyArray<{ name: string; section: string; deps: readonly string[] }>,
  root: { text: string } | { dropped: TestSourceDropReason } = { text: ROOT_LOCK },
): CheckInput {
  const path = (name: string) => `packages/${name}/package.json`;
  const text = (name: string, section: string, deps: readonly string[]) => {
    const body = deps.map((dep) => `\n    ${dep}`).join(",");
    return `{\n  "name": "${name}",\n  "version": "1.0.0",\n  "${section}": {${body}\n  }\n}\n`;
  };
  const diff = members.flatMap(({ name, section, deps }) => [
    `diff --git a/${path(name)} b/${path(name)}`,
    "index 1111111..2222222 100644",
    `--- a/${path(name)}`,
    `+++ b/${path(name)}`,
    `@@ -4,2 +4,${2 + deps.length} @@`,
    `   "${section}": {`,
    ...deps.map((dep, i) => `+    ${dep}${i < deps.length - 1 ? "," : ""}`),
    "   }",
  ]);
  const rootFile = "text" in root ? [{ path: "package-lock.json", text: root.text }] : [];
  const rootDropped = "dropped" in root ? [{ path: "package-lock.json", reason: root.dropped }] : [];
  return {
    ...dependencyCase(CASE),
    diff: { text: [...diff, ""].join("\n") },
    repoFiles: ["package-lock.json", "package.json", ...members.map(({ name }) => path(name))],
    dependencySources: {
      base: {
        files: members.map(({ name, section }) => ({ path: path(name), text: text(name, section, []) })),
        dropped: [],
      },
      head: {
        files: [
          ...rootFile,
          ...members.map(({ name, section, deps }) => ({ path: path(name), text: text(name, section, deps) })),
        ],
        dropped: rootDropped,
      },
    },
  };
}

const PEER_CORP_UTILS = { name: "b", section: "peerDependencies", deps: ['"corp-utils": "^2.0.0"'] };

describe("a private transitive package that becomes a direct dependency (CORE-1248)", () => {
  it("is left out of the lookup plan, and the new public packages stay in it", () => {
    expect(planned(caseInput(), WITH_HOST)).toEqual(PUBLIC_ONLY);
    expect(planned(caseInput(), NO_HOST)).toEqual(PUBLIC_ONLY);
  });

  it("produces no D01 when the registry does not know it, while the public packages do; the report validates", () => {
    for (const layers of [WITH_HOST, NO_HOST]) {
      const report = run(
        caseInput({ dependencySettings: layers, dependencyLookups: { headTime: HEAD_TIME, results: NOT_FOUND } }),
      );
      expect(report.dependencies?.lookups).toBe("done");
      expect(report.dependencies?.checked).toBe(6);
      expect(report.dependencies?.signals.map((s) => [s.id, s.ecosystem, s.path, s.name])).toEqual([
        ["D01", "npm", "package.json", "left-pad"],
        ["D01", "pypi", "pyproject.toml", "idna"],
      ]);
      expect(report.messages.filter((m) => m.code === "DEPENDENCY_D01")).toHaveLength(1);
      const text = JSON.stringify(report);
      expect(text).not.toContain(HOST);
      for (const name of PRIVATE_NAMES) expect(text).not.toContain(name);
    }
  });

  it("raises no D05 for the unchanged private entries, with or without the allowed host", () => {
    for (const layers of [{ allowedHosts: [HOST] }, {}]) {
      const report = run(caseInput({ dependencySettings: layers }));
      expect(report.dependencies?.signals.filter((s) => s.id === "D05")).toEqual([]);
    }
  });

  it("still raises D05 for a private source the pull request moves, unless the host is allowed, and never looks it up", () => {
    const moved = (side: Side, path: string, text: string) =>
      side === "head" && path === "package-lock.json"
        ? text.replace("corp-utils/-/corp-utils-2.0.0.tgz", "corp-utils/-/corp-utils-2.0.1.tgz")
        : text;
    const d05 = (layers: DependencySettingsLayers) =>
      (run(caseInput({ dependencySettings: layers }, moved)).dependencies?.signals ?? [])
        .filter((s) => s.id === "D05")
        .map((s) => [s.path, s.name]);
    expect(d05({})).toEqual([["package-lock.json", "corp-utils"]]);
    expect(d05({ allowedHosts: [HOST] })).toEqual([]);
    expect(planned(caseInput({}, moved), WITH_HOST)).toEqual(PUBLIC_ONLY);
  });

  it("leaves out a transitive package the lockfile resolves from git, with no D05 for the unchanged entry", () => {
    const git = (_side: Side, path: string, text: string) =>
      path === "package-lock.json"
        ? text.replace(
            "https://npm.corp.example/api/npm/npm/corp-utils/-/corp-utils-2.0.0.tgz",
            "git+ssh://git@github.com/corp/corp-utils.git#0123456789abcdef0123456789abcdef01234567",
          )
        : text;
    expect(planned(caseInput({}, git), NO_HOST)).toEqual(PUBLIC_ONLY);
    const report = run(caseInput({ dependencySettings: NO_HOST }, git));
    expect(report.dependencies?.signals.filter((s) => s.id === "D05")).toEqual([]);
  });

  it("leaves it out even when the merge-base copy of the lockfile cannot be parsed", () => {
    const broken = (side: Side, path: string, text: string) =>
      side === "base" && path === "package-lock.json" ? "{" : text;
    expect(planned(caseInput({}, broken), WITH_HOST)).toEqual(PUBLIC_ONLY);
    const report = run(caseInput({ dependencySettings: WITH_HOST }, broken));
    expect(report.dependencies?.unread).toEqual([{ path: "package-lock.json", reason: "unparsable" }]);
  });

  it("leaves out a name the lockfile resolves from the private host anywhere, unless another entry has a public URL", () => {
    const nested = `    "node_modules/@corp/sdk/node_modules/left-pad": {
      "version": "1.2.0",
      "resolved": "https://npm.corp.example/api/npm/npm/left-pad/-/left-pad-1.2.0.tgz"
    },
    "node_modules/chalk": {`;
    const both = (_side: Side, path: string, text: string) =>
      path === "package-lock.json" ? text.replace(`    "node_modules/chalk": {`, nested) : text;
    // The public copy carries its registry URL: the install asks that registry for the name already, so it is judged.
    expect(planned(caseInput({}, both), WITH_HOST)).toEqual(PUBLIC_ONLY);
    // Without the URL nothing shows that the name is public, so it stays out.
    const hostless = (side: Side, path: string, text: string) =>
      both(side, path, text).replace(
        `      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",\n`,
        "",
      );
    expect(planned(caseInput({}, hostless), WITH_HOST)).toEqual({
      planned: [{ ecosystem: "pypi", name: "idna" }],
      overCap: 0,
    });
  });

  it("uses the workspace root lockfile a member manifest is read against, even when the change does not touch it", () => {
    const member = (deps: string) => `{\n  "name": "b",\n  "version": "1.0.0",\n  "dependencies": {${deps}\n  }\n}\n`;
    const diff = [
      "diff --git a/packages/b/package.json b/packages/b/package.json",
      "index 1111111..2222222 100644",
      "--- a/packages/b/package.json",
      "+++ b/packages/b/package.json",
      "@@ -4,2 +4,3 @@",
      '   "dependencies": {',
      '+    "corp-utils": "^2.0.0"',
      "   }",
      "",
    ].join("\n");
    const input: CheckInput = {
      ...dependencyCase(CASE),
      diff: { text: diff },
      repoFiles: ["package-lock.json", "package.json", "packages/b/package.json"],
      dependencySources: {
        base: { files: [{ path: "packages/b/package.json", text: member("") }], dropped: [] },
        head: {
          files: [
            { path: "package-lock.json", text: ROOT_LOCK },
            { path: "packages/b/package.json", text: member('\n    "corp-utils": "^2.0.0"') },
          ],
          dropped: [],
        },
      },
    };
    expect(planned(input, WITH_HOST)).toEqual({ planned: [], overCap: 0 });
    const report = run({
      ...input,
      dependencySettings: WITH_HOST,
      dependencyLookups: { headTime: HEAD_TIME, results: [] },
    });
    expect(report.dependencies?.signals.map((s) => [s.id, s.path])).toEqual([["D04", "packages/b/package.json"]]);
  });
});

describe("a workspace member that only adds a peer dependency (CORE-1248)", () => {
  // The untouched root lockfile resolves `corp-utils` from the private host and installs `left-pad` from the public
  // registry. A peer dependency is no lockfile drift, so D04 does not judge the change, but the root lockfile is still
  // read for the names the lookups leave out.
  const unreadable: Array<{ root: { text: string } | { dropped: TestSourceDropReason }; reason: string }> = [
    { root: { text: "{" }, reason: "unparsable" },
    { root: { dropped: "too-large" }, reason: "too-large" },
  ];

  it("leaves out a peer dependency the root lockfile resolves from the private host, with no signal", () => {
    const input = workspaceInput([PEER_CORP_UTILS]);
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(planned(input, layers)).toEqual({ planned: [], overCap: 0 });
      const report = run({
        ...input,
        dependencySettings: layers,
        dependencyLookups: { headTime: HEAD_TIME, results: NOT_FOUND },
      });
      expect(report.dependencies?.lookups).toBe("done");
      expect(report.dependencies?.checked).toBe(1);
      expect(report.dependencies?.signals).toEqual([]);
      expect(report.dependencies?.unread).toBeUndefined();
      expect(report.messages.filter((m) => m.code.startsWith("DEPENDENCY_"))).toEqual([]);
      const text = JSON.stringify(report);
      expect(text).not.toContain("corp-utils");
      expect(text).not.toContain(HOST);
    }
  });

  it("looks up a peer dependency the root lockfile installs from the registry, and one it does not hold", () => {
    const input = workspaceInput([
      { name: "b", section: "peerDependencies", deps: ['"left-pad": "^1.3.0"', '"fresh-peer": "^1.0.0"'] },
    ]);
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(planned(input, layers)).toEqual({
        planned: [
          { ecosystem: "npm", name: "fresh-peer" },
          { ecosystem: "npm", name: "left-pad" },
        ],
        overCap: 0,
      });
    }
    const results: DependencyLookupResult[] = [
      ...NOT_FOUND,
      { ecosystem: "npm", name: "fresh-peer", outcome: "not-found" },
    ];
    expect(
      signalsOf({ ...input, dependencySettings: NO_HOST, dependencyLookups: { headTime: HEAD_TIME, results } }),
    ).toEqual([
      ["D01", "packages/b/package.json", "left-pad"],
      ["D01", "packages/b/package.json", "fresh-peer"],
    ]);
  });

  it("looks the peer dependency up when the root lockfile cannot be read, and does not fail the change on it", () => {
    const readable = run({ ...workspaceInput([PEER_CORP_UTILS]), dependencySettings: WITH_HOST });
    for (const { root } of unreadable) {
      const input = workspaceInput([PEER_CORP_UTILS], root);
      // The documented limit: with no lockfile to read, the name is looked up.
      expect(planned(input, WITH_HOST)).toEqual({ planned: [{ ecosystem: "npm", name: "corp-utils" }], overCap: 0 });
      const report = run({ ...input, dependencySettings: WITH_HOST });
      expect(report.dependencies?.unread).toBeUndefined();
      expect(report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")).toEqual([]);
      expect(report.dependencies?.signals).toEqual([]);
      expect(report.verdict).toBe(readable.verdict);
    }
  });

  it("still names the unreadable root lockfile when another member's dependencies changed after the peer read", () => {
    for (const { root, reason } of unreadable) {
      const input = workspaceInput(
        [PEER_CORP_UTILS, { name: "c", section: "dependencies", deps: ['"left-pad": "^1.3.0"'] }],
        root,
      );
      const report = run({ ...input, dependencySettings: WITH_HOST });
      expect(report.dependencies?.unread).toEqual([{ path: "package-lock.json", reason }]);
      expect(report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE").map((m) => m.level)).toEqual([
        "error",
      ]);
      expect(report.verdict).toBe("fail");
    }
  });

  it("leaves out a build requirement the lockfile beside pyproject.toml resolves from the private host", () => {
    // The only change to pyproject.toml is a `[build-system] requires` entry, which D04 does not judge.
    const heads = (caseInput().dependencySources as TestSources).head as { files: TestSourceFile[] };
    const original = (heads.files.find((f) => f.path === "pyproject.toml") as TestSourceFile).text;
    const buildOnly = (side: Side, path: string, text: string) => {
      if (path !== "pyproject.toml") return text;
      return side === "base" ? original : `[build-system]\nrequires = ["corp-pyutils==2.0.0"]\n\n${original}`;
    };
    for (const layers of [WITH_HOST, NO_HOST]) expect(planned(caseInput({}, buildOnly), layers)).toEqual(LEFT_PAD_ONLY);
    const lookups = { headTime: HEAD_TIME, results: NOT_FOUND };
    const report = run(caseInput({ dependencySettings: NO_HOST, dependencyLookups: lookups }, buildOnly));
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.name])).toEqual([
      ["D01", "package.json", "left-pad"],
    ]);
    expect(JSON.stringify(report)).not.toContain("corp-pyutils");
  });
});

describe("a manifest changed without the untouched lockfile beside it (CORE-1248)", () => {
  // node-io does not read an untouched lockfile beside a manifest, so the private names it resolves are not known.
  // While D04 blocks the manifest because that lockfile did not change, none of the names it adds is looked up.
  const lookups = { headTime: HEAD_TIME, results: NOT_FOUND };
  const baseText = (path: string) => {
    const base = (caseInput().dependencySources as TestSources).base as { files: TestSourceFile[] };
    return (base.files.find((file) => file.path === path) as TestSourceFile).text;
  };
  const withPeer = (text: string) =>
    text.replace(/\n\}\n$/, `,\n  "peerDependencies": {\n    "corp-utils": "^2.0.0"\n  }\n}\n`);

  it("plans no lookup while D04 blocks the manifest, and the report names no added package", () => {
    for (const [manifest, lock] of [
      ["package.json", "package-lock.json"],
      ["pyproject.toml", "uv.lock"],
    ] as const) {
      for (const layers of [WITH_HOST, NO_HOST]) {
        const input = manifestsOnly([manifest]);
        expect(planned(input, layers)).toEqual({ planned: [], overCap: 0 });
        const report = run({ ...input, dependencySettings: layers, dependencyLookups: lookups });
        expect(report.dependencies?.lookups).toBe("done");
        expect(report.dependencies?.checked).toBe(2);
        expect(report.dependencies?.unread).toBeUndefined();
        expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.detail])).toEqual([
          ["D04", manifest, `dependencies changed but the lockfile ${lock} did not`],
        ]);
        expect(report.messages.filter((m) => m.code.startsWith("DEPENDENCY_")).map((m) => [m.level, m.code])).toEqual([
          ["error", "DEPENDENCY_D04"],
        ]);
        expect(report.verdict).toBe("fail");
        const text = JSON.stringify(report);
        expect(text).not.toContain(HOST);
        for (const name of PRIVATE_NAMES) expect(text).not.toContain(name);
      }
    }
  });

  it("plans no lookup for a peer dependency added beside a removal D04 blocks", () => {
    const edit = (side: Side, path: string, text: string) =>
      side === "head" && path === "package.json"
        ? withPeer(baseText(path).replace(',\n    "chalk": "^5.3.0"', ""))
        : text;
    const input = manifestsOnly(["package.json"], { edit });
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(planned(input, layers)).toEqual({ planned: [], overCap: 0 });
      const report = run({ ...input, dependencySettings: layers, dependencyLookups: lookups });
      expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.line])).toEqual([["D04", "package.json", null]]);
    }
  });

  it("still looks up the names another manifest adds, whose ancestor lockfile was read", () => {
    const root = manifestsOnly(["package.json"]);
    const member = workspaceInput([{ name: "b", section: "dependencies", deps: ['"left-pad": "^1.3.0"'] }]);
    const files = (input: CheckInput, side: Side) =>
      ((input.dependencySources as TestSources)[side] as { files: TestSourceFile[] }).files;
    const both = (side: Side) => ({ files: [...files(root, side), ...files(member, side)], dropped: [] });
    const input: CheckInput = {
      ...member,
      diff: { text: (root.diff as { text: string }).text + (member.diff as { text: string }).text },
      dependencySources: { base: both("base"), head: both("head") },
    };
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(planned(input, layers)).toEqual(LEFT_PAD_ONLY);
      expect(signalsOf({ ...input, dependencySettings: layers, dependencyLookups: lookups })).toEqual([
        ["D01", "packages/b/package.json", "left-pad"],
        ["D04", "package.json", undefined],
        ["D04", "packages/b/package.json", undefined],
      ]);
    }
  });

  it("still looks up the names of a manifest D04 blocks when its untouched ancestor lockfile was read", () => {
    const deps = ['"corp-utils": "^2.0.0"', '"left-pad": "^1.3.0"', '"fresh-dep": "^1.0.0"'];
    const input = workspaceInput([{ name: "b", section: "dependencies", deps }]);
    const results: DependencyLookupResult[] = [
      ...NOT_FOUND,
      { ecosystem: "npm", name: "fresh-dep", outcome: "not-found" },
    ];
    for (const layers of [WITH_HOST, NO_HOST]) {
      expect(planned(input, layers)).toEqual({
        planned: [
          { ecosystem: "npm", name: "fresh-dep" },
          { ecosystem: "npm", name: "left-pad" },
        ],
        overCap: 0,
      });
      expect(
        signalsOf({ ...input, dependencySettings: layers, dependencyLookups: { headTime: HEAD_TIME, results } }),
      ).toEqual([
        ["D01", "packages/b/package.json", "left-pad"],
        ["D01", "packages/b/package.json", "fresh-dep"],
        ["D04", "packages/b/package.json", undefined],
      ]);
    }
  });

  it("still looks up every added name when no lockfile is tracked", () => {
    // The documented limit: with no lockfile to learn them from, the private names are looked up too.
    const manifests = ["package.json", "pyproject.toml"];
    const input = manifestsOnly(manifests, { repoFiles: manifests });
    expect(planned(input, WITH_HOST)).toEqual({
      planned: [
        { ecosystem: "npm", name: "corp-utils" },
        { ecosystem: "npm", name: "left-pad" },
        { ecosystem: "pypi", name: "corp-pyutils" },
        { ecosystem: "pypi", name: "idna" },
      ],
      overCap: 0,
    });
    expect(signalsOf({ ...input, dependencySettings: WITH_HOST, dependencyLookups: lookups })).toEqual([
      ["D01", "package.json", "corp-utils"],
      ["D01", "package.json", "left-pad"],
      ["D01", "pyproject.toml", "corp-pyutils"],
      ["D01", "pyproject.toml", "idna"],
    ]);
  });

  it("still looks up a name added to a requirements file beside an untouched uv.lock", () => {
    // No lockfile governs a requirements file, so no D04 blocks the change.
    const input: CheckInput = {
      ...dependencyCase(CASE),
      diff: {
        text: [
          "diff --git a/requirements.txt b/requirements.txt",
          "index 1111111..2222222 100644",
          "--- a/requirements.txt",
          "+++ b/requirements.txt",
          "@@ -1 +1,2 @@",
          " corp-pysdk==1.0.0",
          "+corp-pyutils==2.0.0",
          "",
        ].join("\n"),
      },
      repoFiles: ["requirements.txt", "uv.lock"],
      dependencySources: {
        base: { files: [{ path: "requirements.txt", text: "corp-pysdk==1.0.0\n" }], dropped: [] },
        head: { files: [{ path: "requirements.txt", text: "corp-pysdk==1.0.0\ncorp-pyutils==2.0.0\n" }], dropped: [] },
      },
    };
    expect(planned(input, WITH_HOST)).toEqual({ planned: [{ ecosystem: "pypi", name: "corp-pyutils" }], overCap: 0 });
    expect(signalsOf({ ...input, dependencySettings: WITH_HOST, dependencyLookups: lookups })).toEqual([
      ["D01", "requirements.txt", "corp-pyutils"],
    ]);
  });

  it("still looks up a peer dependency when it is the only change, because no D04 blocks it", () => {
    // Withholding the name here would let an unknown package through with no finding: without the lookup nothing fails.
    const edit = (side: Side, path: string, text: string) =>
      side === "head" && path === "package.json" ? withPeer(baseText(path)) : text;
    const input = manifestsOnly(["package.json"], { edit });
    expect(planned(input, WITH_HOST)).toEqual({ planned: [{ ecosystem: "npm", name: "corp-utils" }], overCap: 0 });
    expect(signalsOf({ ...input, dependencySettings: WITH_HOST, dependencyLookups: lookups })).toEqual([
      ["D01", "package.json", "corp-utils"],
    ]);
    const off = run({ ...input, dependencySettings: { allowedHosts: [HOST] } });
    expect(off.dependencies?.signals).toEqual([]);
    expect(off.verdict).toBe("warn");
  });
});

describe("planLookups and the off-registry names", () => {
  const dep = (name: string): ManifestDependency => ({
    name,
    named: true,
    spec: "^1.0.0",
    section: "dependencies",
    line: 1,
    kind: "registry",
  });

  it("leaves out a name in offRegistry and plans one that is not", () => {
    const added = [
      { ecosystem: "npm" as const, dep: dep("corp-utils") },
      { ecosystem: "npm" as const, dep: dep("left-pad") },
    ];
    expect(planLookups(added, new Set(["npm:corp-utils"]), ["npm", "pypi"])).toEqual(LEFT_PAD_ONLY);
    expect(planLookups(added, new Set(), ["npm", "pypi"]).planned.map((p) => p.name)).toEqual([
      "corp-utils",
      "left-pad",
    ]);
  });
});
