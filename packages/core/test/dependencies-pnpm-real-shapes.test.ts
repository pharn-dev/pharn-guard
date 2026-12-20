import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { parsePnpmLock } from "../src/dependencies/pnpmLock.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A shape pnpm writes that the reader used to refuse, so that a project with one failed the check for nothing: the
// deprecation message of a package on several lines (a YAML block scalar). Everything beside that form stays unread, and
// so does lockfile version 13.0.

const INT = "sha512-AA==";
const OUT = "https://files.example/evil-pkg-1.0.0.tgz";
const URL_OUT = "resolved from a URL outside the allowed registries";

/** What a change that adds `text` as a pnpm-lock.yaml gives: its D05 details, or `unread` when the check fails on it. */
function judged(text: string): string[] | "unread" {
  const input: CheckInput = {
    ...dependencyCase("pnpm-real-shapes"),
    diff: {
      text: "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml\nnew file mode 100644\n--- /dev/null\n+++ b/pnpm-lock.yaml\n@@ -0,0 +1 @@\n+x\n",
    },
    repoFiles: ["pnpm-lock.yaml"],
    dependencySources: {
      base: { files: [], dropped: [] },
      head: { files: [{ path: "pnpm-lock.yaml", text }], dropped: [] },
    },
  };
  const report = run(input);
  if (report.dependencies?.unread !== undefined) {
    expect(report.dependencies.unread).toEqual([{ path: "pnpm-lock.yaml", reason: "unparsable" }]);
    expect(report.verdict).toBe("fail");
    return "unread";
  }
  return (report.dependencies?.signals ?? []).filter((s) => s.id === "D05").map((s) => s.detail);
}

describe("pnpm-lock.yaml shapes pnpm writes (fixtures/dependencies/pnpm-real-shapes)", () => {
  const report = run(dependencyCase("pnpm-real-shapes"));

  it("reads every one of them", () => {
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")).toEqual([]);
  });

  it("must trigger: a tarball beside or after a message", () => {
    expect(report.dependencies?.signals.map((s) => [s.id, s.path, s.line, s.name, s.detail])).toEqual([
      ["D05", "deprecated-before/pnpm-lock.yaml", 29, "evil-pkg", URL_OUT],
      ["D05", "deprecated-tarball/pnpm-lock.yaml", 20, "evil-pkg", URL_OUT],
    ]);
  });
});

describe("a deprecation message on several lines", () => {
  const lock = (message: string, after = "") =>
    `lockfileVersion: '9.0'\n\npackages:\n\n  evil-pkg@1.0.0:\n    resolution: {integrity: ${INT}}\n${message}${after}\nsnapshots:\n\n  evil-pkg@1.0.0: {}\n`;

  it("is read in every header pnpm writes, and ends where YAML ends it", () => {
    for (const header of ["|-", "|", "|+", ">-", ">", ">+"]) {
      expect(judged(lock(`    deprecated: ${header}\n      one: {\n\n      - "two\n`)), header).toEqual([]);
    }
    // A text that starts with a space has its indentation in the header.
    expect(judged(lock("    deprecated: |2-\n\n        one\n      two\n"))).toEqual([]);
    expect(judged(lock("    deprecated: |-\r\n      one\r\n      two\r\n"))).toEqual([]);
    // What follows at the key's own indentation is not the message.
    const entry = `  other@1.0.0:\n    resolution: {integrity: ${INT}, tarball: ${OUT}}\n`;
    expect(judged(lock("    deprecated: |-\n      one\n", `\n${entry}`))).toEqual([URL_OUT]);
    expect(judged(lock("    deprecated: |-\n      one\n  # comment\n", entry))).toEqual([URL_OUT]);
    const git = lock("    deprecated: |-\n      one\n    version: 2.0.0\n").replaceAll(
      "pkg@1.0.0:",
      "pkg@https://x/y:",
    );
    expect(parsePnpmLock(git)?.entries.map((e) => [e.version, e.integrity])).toEqual([["2.0.0", INT]]);
  });

  it("is unread in any form pnpm does not write", () => {
    for (const message of [
      "    deprecated: |-\n", // no text
      "    deprecated: |-\n\n",
      "    deprecated: |-\n    version: 2.0.0\n",
      "    deprecated: |-\n     one\n", // indented by 1, by 3
      "    deprecated: |-\n       one\n      two\n",
      "    deprecated: |-\n         \n      one\n", // a blank line longer than the text's indentation sets it
      "    deprecated: |2-\n     one\n",
      "    deprecated: |4-\n        one\n",
      "    deprecated: |-2\n      one\n",
      "    deprecated: |- # comment\n      one\n",
      "    deprecated: |-\n      one\n     two\n",
      "    deprecated: |-\n      one\n\ttwo\n",
      "    deprecated: |-\n      one\r      two\n",
      '    "deprecated": |-\n      one\n',
      "    engines: |-\n      one\n", // any other key, a source or an integrity above all
      `    integrity: |-\n      ${INT}\n`,
      `    resolution: |-\n      {tarball: ${OUT}}\n`,
    ]) {
      const text = message.includes("resolution")
        ? lock("").replace(`    resolution: {integrity: ${INT}}\n`, message)
        : lock(message);
      expect(judged(text), JSON.stringify(message)).toBe("unread");
    }
    for (const field of ["tarball", "integrity", "type", "repo", "directory"]) {
      const text = lock("").replace(`{integrity: ${INT}}`, `\n      ${field}: |-\n        ${OUT}`);
      expect(judged(text), field).toBe("unread");
    }
  });

  it("is unread where the key is no field of a package", () => {
    for (const text of [
      "packages:\n\n  deprecated: |-\n    one\n",
      "importers:\n\n  .:\n    dependencies:\n      deprecated: |-\n        link:x\n",
      "importers:\n\n  .:\n    deprecated: |-\n      one\n",
      "packages:\n\n  a@1.0.0:\n    engines:\n      deprecated: |-\n        one\n",
      "deprecated: |-\n  one\n",
      "overrides:\n  deprecated: |-\n    link:x\n",
    ]) {
      expect(judged(`lockfileVersion: '9.0'\n\n${text}`), text).toBe("unread");
    }
  });
});

describe("lockfile version 13.0", () => {
  it("is unread, as JSON and as YAML: pnpm 12 writes it only on request, and calls it experimental", () => {
    const parts = { projects: { ".": {} }, packages: { "evil-pkg@1.0.0": { integrity: INT } } };
    for (const text of [
      JSON.stringify({ lockfileVersion: "13.0" }),
      JSON.stringify({ lockfileVersion: "13.0", ...parts }),
      JSON.stringify({ lockfileVersion: "13.0", ...parts }, null, "\t"),
      JSON.stringify({ lockfileVersion: "9.0", ...parts }, null, 2),
      `---\nlockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n\n---\n${JSON.stringify({ lockfileVersion: "13.0", ...parts }, null, 2)}`,
      `---\n${JSON.stringify({ lockfileVersion: "13.0" })}\n---\nlockfileVersion: '9.0'\n`,
      `lockfileVersion: '13.0'\n\npackages:\n\n  evil-pkg@1.0.0:\n    integrity: ${INT}\n`,
      "lockfileVersion: 13.0\n",
    ]) {
      expect(judged(text), text).toBe("unread");
    }
  });
});
