import { describe, expect, it } from "vitest";
import type { ReportDependencies } from "../src/dependencies/check.js";
import { renderMarkdown } from "../src/render/markdown.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A13 (dependency safety): the "📦 Dependencies" section of the comment. It appears only when the change added or changed
// a dependency (or something could not be checked), lists each finding with its hint once per id, and the 💬 Messages
// section then leaves out what it lists.

const section = (markdown: string): string => {
  const start = markdown.indexOf("### 📦 Dependencies");
  if (start === -1) return "";
  const next = markdown.indexOf("\n### ", start + 1);
  return markdown.slice(start, next === -1 ? undefined : next);
};

describe("the Dependencies section", () => {
  it("lists the findings blocks first with names, versions and one hint per id, and moves their message out of Messages", () => {
    const markdown = renderMarkdown(run(dependencyCase("d05-manifest")));
    expect(section(markdown)).toBe(
      [
        "### 📦 Dependencies",
        "",
        "5 added or changed dependencies checked · registry lookups off",
        "",
        "- ❌ **D05** `package.json:7` `from-git` — declared from a git repository",
        "  - Hint: Depend on a published registry version, name the host of a registry your team runs in dependency-allowed-hosts, or remove it. To keep a git source, a maintainer reviews it and merges over the check.",
        "- ❌ **D05** `package.json:8` `from-tarball` — declared from a URL outside the allowed registries",
        "- ❌ **D05** `package.json:9` `from-disk` — declared from a local file",
        "",
      ].join("\n"),
    );
    expect(markdown).not.toContain("DEPENDENCY_D05");
    expect(markdown).not.toContain("dependencies come from outside the allowed registries");
  });

  it("says when nothing was found, and shows the unread line with its hint", () => {
    expect(section(renderMarkdown(run(dependencyCase("clean-bump"))))).toBe(
      "### 📦 Dependencies\n\n4 added or changed dependencies checked · registry lookups off\n\nNo dependency findings.\n",
    );
    const unread = run(
      dependencyCase("d05-manifest", { dependencySources: { base: { unavailable: "x" }, head: { unavailable: "x" } } }),
    );
    const text = section(renderMarkdown(unread));
    expect(text).toContain(
      "- ⚠️ Not checked: 1 manifest or lockfile file could not be read, so dependency safety did not check it: \\`package.json\\` (unavailable).",
    );
    // Re-pinned for CORE-100 part 2: the per-file cap is 32 MiB now, and the hint names it. CORE-140: the hint is the
    // code's fix.hint, which names the cap too. CORE-14 follow-up: it names `fetch-depth: 0` again.
    expect(text).toContain(
      "  - Hint: Check that the manifest or lockfile the report names parses and stays under 32 MiB, on a checkout of the pull request head with `fetch-depth: 0`.",
    );
  });

  it("CORE-100: shows an unread line the pull request can cause with the error icon", () => {
    const unread = run(dependencyCase("unparsable"));
    const text = section(renderMarkdown(unread));
    expect(text).toContain(
      "- ❌ Not checked: 3 manifest or lockfile files could not be read, so dependency safety did not check them: \\`package.json\\` (unparsable), \\`pnpm-lock.yaml\\` (unparsable), \\`pyproject.toml\\` (unparsable).",
    );
    expect(text).not.toContain("⚠️ Not checked");
  });

  it("has no section without a dependencies object, and treats a hand-built one as untrusted", () => {
    const report = run(dependencyCase("d05-manifest", { dependencySettings: { input: "never" } }));
    expect(renderMarkdown(report)).not.toContain("📦");
    // Not a ReportDependencies on purpose: the renderer must treat a hand-built object as untrusted.
    const odd = {
      ...report,
      dependencies: { checked: 2, lookups: "weird", signals: "nope" } as unknown as ReportDependencies,
    };
    expect(section(renderMarkdown(odd))).toBe(
      "### 📦 Dependencies\n\n2 added or changed dependencies checked · registry lookups off\n\nNo dependency findings.\n",
    );
  });
});
