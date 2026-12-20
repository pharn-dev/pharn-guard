import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// The four public hosts are two registries: npm's (registry.npmjs.org, registry.yarnpkg.com) and PyPI's (pypi.org,
// files.pythonhosted.org). A source on the other ecosystem's hosts is off its registry. Each fixture under registry-hosts/
// has such a source beside controls on each host of its own ecosystem.

const d05 = (input: CheckInput, allowedHosts: string[] = []) => {
  const report = run({ ...input, dependencySettings: { allowedHosts } });
  expect(report.dependencies?.unread).toBeUndefined();
  return (report.dependencies?.signals ?? [])
    .filter((s) => s.id === "D05")
    .map((s) => [s.path, s.line, s.name ?? null]);
};
const names = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  )?.planned.map((p) => p.name);

describe("a source on the other ecosystem's registry host", () => {
  it("is D05 in every manifest and lockfile, beside sources on its own registry that are not", () => {
    const cases: Array<[string, Array<[string, number, string | null]>]> = [
      [
        "npm",
        [
          ["package-lock.json", 27, "left-pad"],
          ["package.json", 8, "left-pad"],
        ],
      ],
      ["pnpm", [["pnpm-lock.yaml", 15, "left-pad"]]],
      ["yarn-classic", [["yarn.lock", 16, "left-pad"]]],
      ["yarn-berry", [["yarn.lock", 14, "left-pad"]]],
      [
        "uv",
        [
          ["uv.lock", 16, "evil-index"],
          ["uv.lock", 21, "evil-url"],
        ],
      ],
      [
        "poetry",
        [
          ["poetry.lock", 13, "evil-index"],
          ["poetry.lock", 21, "evil-url"],
        ],
      ],
      [
        "pip",
        [
          ["requirements.txt", 2, null],
          ["requirements.txt", 5, "evil"],
        ],
      ],
      [
        "pyproject",
        [
          ["pyproject.toml", 3, "evil"],
          ["pyproject.toml", 7, "evil-source"],
          ["pyproject.toml", 13, null],
          ["pyproject.toml", 17, null],
        ],
      ],
    ];
    for (const [name, expected] of cases) {
      const input = dependencyCase(`registry-hosts/${name}`);
      expect(d05(input), name).toEqual(expected);
      expect(run(input).verdict, name).toBe("fail");
    }
  });

  it("is D05 inside what yarn wraps a URL in: an archive URL, an alias or a patch, also under the alias of a classic entry", () => {
    const input = dependencyCase("registry-hosts/yarn-wrapped");
    expect(d05(input)).toEqual([
      ["classic/yarn.lock", 9, "left-pad"],
      ["package.json", 5, "alias-other"],
      ["package.json", 7, "patch-other"],
      ["yarn.lock", 5, "left-pad"],
      ["yarn.lock", 35, "right-pad"],
    ]);
    expect(d05(input, ["files.pythonhosted.org"])).toEqual([]);
    expect(names(input)).toEqual(["chalk"]);
  });

  it("is looked up under no name", () => {
    expect(names(dependencyCase("registry-hosts/npm"))).toEqual(["chalk", "ms"]);
    expect(names(dependencyCase("registry-hosts/pip"))).toEqual(["fresh-py"]);
    expect(names(dependencyCase("registry-hosts/pyproject"))).toEqual(["fresh-py", "fresh-source"]);
  });

  it("passes when the run allows that host, spelled plainly", () => {
    const npm = dependencyCase("registry-hosts/npm");
    expect(d05(npm, ["files.pythonhosted.org"])).toEqual([]);
    const pip = dependencyCase("registry-hosts/pip");
    expect(d05(pip, ["registry.npmjs.org"])).toEqual([]);
    const edit = (input: CheckInput, from: string, to: string): CheckInput => {
      const sources = input.dependencySources as TestSources;
      const head = sources.head as { files: Array<{ path: string; text: string }>; dropped: [] };
      const files = head.files.map((file) => ({ ...file, text: file.text.replace(from, to) }));
      expect(files).not.toEqual(head.files);
      return { ...input, dependencySources: { ...sources, head: { files, dropped: [] } } };
    };
    const marked = edit(pip, "evil-1.0.0.tgz", "evil-1.0.0.tgz ; python_version > '3'");
    expect(d05(marked, ["registry.npmjs.org"])).toEqual([]);
    const odd = edit(
      npm,
      `"left-pad": "https://files.pythonhosted.org/`,
      `"left-pad": "https://files.pythonhosted.org//`,
    );
    expect(d05(odd, ["files.pythonhosted.org"])).toContainEqual(["package.json", 8, "left-pad"]);
  });

  it("does not keep the name of an entry that was already there out of the lookups", () => {
    const npm = dependencyCase("registry-hosts/npm");
    const sources = npm.dependencySources as TestSources;
    type Side = { files: Array<{ path: string; text: string }>; dropped: [] };
    const head = (sources.head as Side).files;
    const lock = head.filter((file) => file.path === "package-lock.json");
    const declares = head.map((file) =>
      file.path === "package.json"
        ? { ...file, text: file.text.replace(/"left-pad": "[^"]*"/, '"left-pad": "^1.3.0"') }
        : file,
    );
    const base = [...(sources.base as Side).files.filter((file) => file.path === "package.json"), ...lock];
    const input = {
      ...npm,
      dependencySources: { base: { files: base, dropped: [] }, head: { files: declares, dropped: [] } },
    };
    expect(names(input as CheckInput)).toContain("left-pad");
  });
});
