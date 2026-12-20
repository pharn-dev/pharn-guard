import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A pyproject.toml can move a package to PyPI without changing its dependency: a `[tool.uv.sources]` entry is dropped or
// names another index. The lockfile then has the explicit PyPI index for a name it took from elsewhere at the merge base.

const CASE = "lookups-moved-source/uv";
const planned = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  )?.planned.map((p) => p.name);

type Side = { files: Array<{ path: string; text: string }>; dropped: [] };
/** The case with the text of one side's lockfile (or pyproject.toml) edited. */
const edited = (side: "base" | "head", path: string, edit: (text: string) => string): CheckInput => {
  const input = dependencyCase(CASE);
  const sources = input.dependencySources as TestSources;
  const files = (sources[side] as Side).files.map((f) => (f.path === path ? { ...f, text: edit(f.text) } : f));
  expect(files).not.toEqual((sources[side] as Side).files);
  return { ...input, dependencySources: { ...sources, [side]: { files, dropped: [] } } };
};

describe("a dependency whose lockfile newly takes it from PyPI", () => {
  it("is looked up when the pull request drops or edits its source, once, and its own line is named", () => {
    const input = dependencyCase(CASE);
    expect(planned(input)).toEqual(["moved-git", "moved-index", "moved-member"]);
    const report = run({
      ...input,
      dependencySettings: { input: "lookup" },
      dependencyLookups: {
        headTime: null,
        results: ["moved-git", "moved-index", "moved-member"].map((name) => ({
          ecosystem: "pypi",
          name,
          outcome: name === "moved-git" ? "not-found" : "found",
        })),
      },
    } as CheckInput);
    expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.line, s.name])).toEqual([
      ["D01", "pyproject.toml", 6, "moved-git"],
    ]);
  });

  it("is looked up once when the same change bumps its version or turns its git or URL spec into one", () => {
    const bumped = edited("head", "pyproject.toml", (text) => text.replace("moved-git>=1", "moved-git>=2"));
    expect(planned(bumped)).toEqual(["moved-git", "moved-index", "moved-member"]);
    const input = edited("base", "pyproject.toml", (text) =>
      text.replace("moved-git>=1", "moved-git @ git+https://h.example/moved-git"),
    );
    const results = [{ ecosystem: "pypi" as const, name: "moved-git", outcome: "not-found" as const }];
    const report = run({
      ...input,
      dependencySettings: { input: "lookup" },
      dependencyLookups: { headTime: null, results },
    });
    expect(report.dependencies?.signals.filter((s) => s.id === "D01").map((s) => [s.line, s.name])).toEqual([
      [6, "moved-git"],
    ]);
  });

  it("is not looked up while nothing in the lockfile shows that PyPI is asked for it", () => {
    const index = 'source = { registry = "https://pypi.org/simple" }';
    for (const source of [
      'source = { registry = "https://pypi.corp.example/simple" }',
      'source = { git = "https://h.example/moved-git#0123456789abcdef0123456789abcdef01234567" }',
      "",
    ]) {
      const at = `name = "moved-git"\nversion = "1.0.0"\n`;
      const input = edited("head", "uv.lock", (text) => text.replace(`${at}${index}`, `${at}${source}`));
      expect(planned(input), source).toEqual(["moved-index", "moved-member"]);
    }
  });

  it("is not looked up when the base already took it from PyPI, or had no entry of it", () => {
    const corp = 'name = "moved-index"\nversion = "1.0.0"\nsource = { registry = "https://pypi.corp.example/simple" }';
    const inBase = edited("base", "uv.lock", (text) =>
      text.replace(corp, corp.replace("pypi.corp.example", "pypi.org")),
    );
    expect(planned(inBase)).toEqual(["moved-git", "moved-member"]);
    const absent = edited("base", "uv.lock", (text) => text.replace(`[[package]]\n${corp}`, ""));
    expect(planned(absent)).toEqual(["moved-git", "moved-member"]);
  });

  it("is looked up when both files move to another directory, renamed or not, and not when the lockfile is new", () => {
    const input = dependencyCase(CASE);
    const sources = input.dependencySources as TestSources;
    const move = (path: string) => `app/${path}`;
    const head = (sources.head as Side).files.map((f) => ({ ...f, path: move(f.path) }));
    const entry = (from: string, to: string) =>
      `diff --git a/${from} b/${to}\nsimilarity index 90%\nrename from ${from}\nrename to ${to}\n`;
    const gone =
      "diff --git a/uv.lock b/uv.lock\ndeleted file mode 100644\n--- a/uv.lock\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n";
    const fresh =
      "diff --git a/app/uv.lock b/app/uv.lock\nnew file mode 100644\n--- /dev/null\n+++ b/app/uv.lock\n@@ -0,0 +1 @@\n+a\n";
    const moved = (text: string): CheckInput => ({
      ...input,
      diff: { text },
      repoFiles: input.repoFiles.map(move),
      dependencySources: { base: sources.base, head: { files: head, dropped: [] } },
    });
    const manifest = entry("pyproject.toml", "app/pyproject.toml");
    const all = ["moved-git", "moved-index", "moved-member"];
    expect(planned(moved(`${manifest}${entry("uv.lock", "app/uv.lock")}`))).toEqual(all);
    expect(planned(moved(`${fresh}${manifest}${gone}`))).toEqual(all);
    expect(planned(moved(`${fresh}${manifest}`))).toEqual([]);
  });

  it("is sent under no name a transitive or build dependency has", () => {
    // corp-transitive moves as well, but the pull request declares it nowhere.
    expect(planned(dependencyCase(CASE))).not.toContain("corp-transitive");
    const build = (text: string) => `[build-system]\nrequires = ["corp-transitive"]\n\n${text}`;
    const input = edited("head", "pyproject.toml", build);
    const sources = input.dependencySources as TestSources;
    const base = (sources.base as Side).files.map((f) =>
      f.path === "pyproject.toml" ? { ...f, text: build(f.text) } : f,
    );
    expect(planned({ ...input, dependencySources: { ...sources, base: { files: base, dropped: [] } } })).toEqual([
      "moved-git",
      "moved-index",
      "moved-member",
    ]);
  });
});
