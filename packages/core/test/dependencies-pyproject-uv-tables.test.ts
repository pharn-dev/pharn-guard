import { describe, expect, it } from "vitest";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff as parse, planDependencyLookups } from "../src/index.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// The dependency tables of [tool.uv] and poetry's requires-plugins. They were not read, so a git or URL dependency there
// gave nothing, where the same line in [dependency-groups] is D05. fixtures/dependencies/pyproject-uv-tables holds one
// pyproject.toml per table, pyproject-uv-tables-d04 two beside a uv.lock the change leaves as it is.

const signals = (name: string, id: string) =>
  (run(dependencyCase(name)).dependencies?.signals ?? [])
    .filter((signal) => signal.id === id)
    .map(({ path, line, name: dep, detail }) => [path, line, dep ?? null, detail]);

const GIT = "declared from a git repository";
const URL = "declared from a URL outside the allowed registries";

describe("pyproject.toml: uv's own dependency tables and poetry's plugins", () => {
  it("flags a git or URL dependency in each table as D05, and a registry one in none", () => {
    expect(signals("pyproject-uv-tables", "D05")).toEqual([
      ["build-constraint/pyproject.toml", 7, "requests", URL],
      ["constraint/pyproject.toml", 7, "requests", URL],
      ["dev/pyproject.toml", 7, "evil", GIT],
      ["extra-build/pyproject.toml", 7, "evil", GIT],
      ["extra-build/pyproject.toml", 7, "requests", URL],
      ["override/pyproject.toml", 7, "requests", URL],
      ["poetry-plugin/pyproject.toml", 9, "evil-plugin", GIT],
    ]);
  });

  it("asks the lockfile for dev-dependencies only: overrides, constraints and build packages are no entry of it", () => {
    expect(signals("pyproject-uv-tables-d04", "D04")).toEqual([
      [
        "dev-dependency/pyproject.toml",
        7,
        null,
        "dependencies changed but the lockfile dev-dependency/uv.lock did not",
      ],
    ]);
  });

  it("looks up what a table installs, never a package an override or a constraint only limits", () => {
    const { diff, dependencySources, repoFiles } = dependencyCase("pyproject-uv-tables");
    const input = run(dependencyCase("pyproject-uv-tables"));
    expect(input.dependencies?.lookups).toBe("off");
    const planned = planDependencyLookups(
      parse((diff as { text: string }).text),
      dependencySources as NonNullable<typeof dependencySources>,
      repoFiles,
      resolveDependencySettings({ input: "lookup" }),
    );
    expect(planned?.planned.map(({ name }) => name)).toEqual(["poetry-plugin-export", "pytest", "setuptools"]);
  });
});
