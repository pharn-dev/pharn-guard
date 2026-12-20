import { describe, expect, it } from "vitest";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A git source is its repository and what is taken from it: a branch, tag or revision (GitHub serves the head of a pull
// request from a fork as `refs/pull/<n>/head` of the repository it is opened on), the commit a lockfile resolved, and a
// directory. The fixture changes one of them at a time and never the repository.

describe("a git or URL source whose revision or directory changes", () => {
  it("is D05 in pyproject.toml tables, poetry.lock and pnpm-lock.yaml, and not when only its marker does (fixture)", () => {
    const report = run(dependencyCase("git-revisions"));
    const GIT = "from a git repository";
    const declared = (line: number, name: string, from = GIT) => ["uv/pyproject.toml", line, `declared ${from}`, name];
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.dependencies?.signals.map((s) => [s.path, s.line, s.detail, s.name])).toEqual([
      ["pnpm-commit/pnpm-lock.yaml", 13, `resolved ${GIT}`, "foo"],
      ["pnpm-path/pnpm-lock.yaml", 13, `resolved ${GIT}`, "foo"],
      ["poetry-lock/poetry.lock", 1, `resolved ${GIT}`, "by-commit"],
      ["poetry-lock/poetry.lock", 16, `resolved ${GIT}`, "by-subdirectory"],
      ["poetry/poetry.lock", 1, `resolved ${GIT}`, "foo"],
      ["poetry/pyproject.toml", 7, `declared ${GIT}`, "foo"],
      declared(7, "by-branch"),
      declared(9, "by-rev"),
      declared(10, "by-subdirectory"),
      declared(11, "by-tag"),
      declared(12, "by-url", "from a URL outside the allowed registries"),
    ]);
    expect(report.verdict).toBe("fail");
  });

  it("is D05 in a lockfile of one pnpm branch, compared with the main one, and in yarn.lock under the same header (fixture)", () => {
    const { dependencies } = run(dependencyCase("git-revisions-row"));
    expect(dependencies?.unread).toBeUndefined();
    // `pnpm-lock.same.yaml` has the commit of the `pnpm-lock.yaml` beside it.
    expect(dependencies?.signals.map((s) => [s.id, s.path, s.detail, s.name])).toEqual([
      ["D05", "berry/yarn.lock", "resolved from a URL outside the allowed registries", "foo"],
      ["D05", "classic/yarn.lock", "resolved from a git repository", "foo"],
      ["D05", "pnpm-lock.moved.yaml", "resolved from a git repository", "foo"],
    ]);
  });
});
