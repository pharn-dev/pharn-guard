import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import type { DependencyLookupResult } from "../src/dependencies/lookup.js";
import { type DependencySettingsLayers, resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A D01, D02 or D03 finding names the package that was looked up. For an alias or a direct URL that is not the key the
// dependency has in the manifest, which is a local name.

const HEAD_TIME = Date.UTC(2026, 10, 8);
const DAY = 86_400_000;

/** The report of a run in which every planned package has this answer; schema-validated. */
function looked(input: CheckInput, answer: Partial<DependencyLookupResult> = { outcome: "not-found" }) {
  const layers: DependencySettingsLayers = { input: "lookup" };
  const planned = planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings(layers),
  )?.planned;
  const results = (planned ?? []).map((each): DependencyLookupResult => ({ ...each, outcome: "found", ...answer }));
  return run({ ...input, dependencySettings: layers, dependencyLookups: { headTime: HEAD_TIME, results } });
}

/** The findings of that run, as `id name path`. */
const named = (...args: Parameters<typeof looked>) =>
  (looked(...args).dependencies?.signals ?? []).map((s) => `${s.id} ${s.name} ${s.path}`);

/** A change of one file from `base` to `head`, beside files that stay as they are. */
function change(path: string, base: string, head: string, beside: Record<string, string> = {}): CheckInput {
  const others = Object.entries(beside).map(([at, text]) => ({ path: at, text }));
  return {
    ...dependencyCase("lookups-pnpm-catalog/catalog-only"),
    diff: { text: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n` },
    repoFiles: [path, ...Object.keys(beside)],
    dependencySources: {
      base: { files: [{ path, text: base }, ...others], dropped: [] },
      head: { files: [{ path, text: head }, ...others], dropped: [] },
    },
  };
}
const npm = (spec: string) => change("package.json", "{}", JSON.stringify({ dependencies: { key: spec } }));
const pypi = (line: string) => change("requirements.txt", "\n", `${line}\n`);

describe("the package a lookup finding names", () => {
  it("is the target of an alias and the package of a direct URL, in D01, D02 and D03", () => {
    const url = "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz";
    for (const spec of ["npm:evil@^1.0.0", url]) {
      expect(named(npm(spec)), spec).toEqual(["D01 evil package.json"]);
      const young = { firstPublished: HEAD_TIME - DAY, weeklyDownloads: 3 };
      expect(named(npm(spec), young), spec).toEqual(["D02 evil package.json", "D03 evil package.json"]);
    }
    const file = "https://files.pythonhosted.org/packages/aa/bb/cc/evil-1.0.tar.gz";
    expect(named(pypi(`Key_Pkg @ ${file}`))).toEqual(["D01 evil requirements.txt"]);
  });

  it("is the dependency itself, as the manifest writes it, when that was looked up", () => {
    expect(named(npm("^1.0.0"))).toEqual(["D01 key package.json"]);
    expect(named(npm("npm:key@^1.0.0"))).toEqual(["D01 key package.json"]);
    expect(named(pypi("Key_Pkg==1.0"))).toEqual(["D01 Key_Pkg requirements.txt"]);
  });

  it("is the one pnpm installs for a catalog: dependency, an override and a package extension", () => {
    const found = (name: string) => named(dependencyCase(`lookups-pnpm-catalog/${name}`)).sort();
    expect(found("catalog-only")).toEqual(["D01 fresh-alias pnpm-lock.yaml", "D01 fresh-url pnpm-lock.yaml"]);
    expect(found("workspace-override")).toEqual(["D01 fresh-override pnpm-lock.yaml"]);
    // `corp-local` is looked up by its own name and by the alias behind it: each package has its finding.
    const targets = ["fresh-alias", "fresh-extension", "fresh-local", "fresh-override", "fresh-own"];
    expect(found("manifest")).toEqual(
      ["corp-local", "corp-scoped", ...targets].map((name) => `D01 ${name} package.json`),
    );
    expect(found("planted-lockfile")).toEqual([
      "D01 chalk packages/app/package.json",
      "D01 evil packages/app/package.json",
    ]);
  });

  it("is named once when two lockfiles show the same package for one dependency", () => {
    const lock =
      "lockfileVersion: '9.0'\n\nimporters:\n\n  DIR:\n    dependencies:\n      key:\n        specifier: 'catalog:'\n        version: evil@1.0.0\n";
    const beside = {
      "packages/app/pnpm-lock.yaml": lock.replace("DIR", "."),
      "pnpm-lock.yaml": lock.replace("DIR", "packages/app"),
    };
    const path = "packages/app/package.json";
    const input = change(path, "{}", JSON.stringify({ dependencies: { key: "catalog:" } }), beside);
    // The lockfile beside the manifest did not change, which is D04 and holds the names back: so it changes too.
    const text = `${(input.diff as { text: string }).text}diff --git a/packages/app/pnpm-lock.yaml b/packages/app/pnpm-lock.yaml\n--- a/packages/app/pnpm-lock.yaml\n+++ b/packages/app/pnpm-lock.yaml\n@@ -1 +1 @@\n-a\n+b\n`;
    expect(named({ ...input, diff: { text } })).toEqual([`D01 evil ${path}`, `D01 key ${path}`]);
  });

  it("counts in the message, which lists the place of two packages once", () => {
    const young = { firstPublished: HEAD_TIME - DAY, weeklyDownloads: 1_000_000 };
    const { messages } = looked(dependencyCase("lookups-pnpm-catalog/planted-lockfile"), young);
    const text = messages.find((m) => m.code === "DEPENDENCY_D02")?.text;
    expect(text).toMatch(/^2 added packages were .*: `packages\/app\/package\.json:6`\.$/);
  });

  it("is each of two packages when an npm: value can be a version or a package", () => {
    const young = { firstPublished: HEAD_TIME - DAY, weeklyDownloads: 1_000_000 };
    expect(named(npm("npm:1.0.0"), young).sort()).toEqual(["D02 1.0.0 package.json", "D02 key package.json"]);
  });

  it("is the package a file that a requirements file includes asks for, at that file", () => {
    const url = "https://files.pythonhosted.org/packages/aa/bb/cc/evil-1.0.tar.gz";
    const included = (option: string) =>
      change("deps.in", "\n", `Key_Pkg @ ${url}\nOther_Pkg==1.0\n${url}\n`, {
        "requirements.txt": `${option} deps.in\n`,
      });
    expect(named(included("-r"))).toEqual(["D01 evil deps.in", "D01 Other_Pkg deps.in", "D01 evil deps.in"]);
    expect(named(included("-c")), "a constraints file installs nothing").toEqual([]);
  });

  it("does not change what a D04 or D05 finding names", () => {
    expect(named(npm("github:corp/evil"))).toEqual(["D05 key package.json"]);
  });
});
