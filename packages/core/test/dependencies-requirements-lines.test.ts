import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { parsePyproject, parseRequirements } from "../src/dependencies/pythonManifest.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import type { ParsedManifest } from "../src/dependencies/types.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// A requirements file is read as pip reads it and as uv reads it. pip ends a line where Python's `str.splitlines` does,
// joins lines before it cuts comments, and takes a text for a URL after Python's `urlsplit` has cleaned it; uv ends a line
// at CR and LF only. Every expected pip result here was read from pip 24.3.1's own parser (`parse_requirements` and
// `install_req_from_parsed_requirement`), uv's from the source of its uv-requirements-txt crate.

const read = (text: string): ParsedManifest => {
  const parsed = parseRequirements(text);
  expect(parsed, JSON.stringify(text)).not.toBeNull();
  return parsed as ParsedManifest;
};
const deps = (text: string) => read(text).deps.map((d) => [d.name, d.line, d.kind]);
const indexes = (text: string) => read(text).indexes.map((i) => [i.url, i.line, i.allowed]);

const planned = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  )?.planned.map((p) => p.name);

/** The signals of a change of requirements.txt, in the default mode, and the names its lookups would send. */
const judge = (head: string, base = "") => {
  const input: CheckInput = {
    ...dependencyCase("requirements-line-ends"),
    diff: {
      text: "diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1 +1 @@\n-a\n+b\n",
    },
    repoFiles: ["requirements.txt"],
    dependencySources: {
      base: { files: [{ path: "requirements.txt", text: base }], dropped: [] },
      head: { files: [{ path: "requirements.txt", text: head }], dropped: [] },
    },
  };
  const found = run(input).dependencies;
  return {
    d05: (found?.signals ?? []).filter((s) => s.id === "D05").map((s) => [s.line, s.detail]),
    unread: found?.unread !== undefined,
    checked: found?.checked,
    names: planned(input),
  };
};
const GIT = "declared from a git repository";
const URL_ = "declared from a URL outside the allowed registries";
const LOCAL = "declared from a local file";
const INDEX = "adds a package index outside the allowed registries";
const FILE = "https://files.pythonhosted.org/packages/aa/bb/evil-1.0.tar.gz";

describe("the lines of a requirements file", () => {
  it("sees what pip or uv installs behind each line end, and nothing behind the controls (fixture)", () => {
    const input = dependencyCase("requirements-line-ends");
    expect(planned(input)).toEqual([
      ...["cr", "ff", "fs", "gs"].map((end) => `fresh-${end}`),
      "fresh-include",
      "fresh-joined",
      ...["ls", "nel", "ps", "rs"].map((end) => `fresh-${end}`),
      "fresh-space",
      "fresh-vt",
      "requests",
    ]);
    const report = run(input);
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.dependencies?.signals.map((s) => [s.path, s.line, s.id, s.detail])).toEqual([
      ["requirements/archive.txt", 1, "D05", LOCAL],
      ["requirements/index-uv.txt", 1, "D05", INDEX],
      ["requirements/scheme-control.txt", 1, "D05", URL_],
      ["requirements/scheme-tab.txt", 1, "D05", URL_],
    ]);
    expect(report.verdict).toBe("fail");
  });

  it("ends a line at each character pip does, also after an include, and counts lines as git does", () => {
    for (const end of ["\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"]) {
      const label = JSON.stringify(end);
      expect(deps(`a==1\n# note${end}evil==1.0\n`), label).toEqual([
        ["a", 1, "registry"],
        ["evil", 2, "registry"],
      ]);
      expect(deps(`-c c.txt${end}evil==1.0`), label).toEqual([["evil", 1, "registry"]]);
      expect(deps(`-r c.txt${end}evil==1.0`), label).toEqual([["evil", 1, "registry"]]);
      expect(judge(`# note${end}evil @ git+https://h.example/x\n`).d05, label).toEqual([[1, GIT]]);
      expect(judge(`# note${end}--index-url https://evil.example/simple\n`).d05, label).toEqual([[1, INDEX]]);
    }
    expect(deps("a==1\r\nb==2\rc==3\nd==4").map(([, line]) => line)).toEqual([1, 2, 2, 3]);
    // Not a line end for either tool: the comment goes on.
    for (const other of ["\x1f", "\u00a0", "\t", "\u200b", "\ufeff"]) {
      expect(deps(`# note${other}evil==1.0\n`), JSON.stringify(other)).toEqual([]);
    }
  });

  it("keeps uv's reading of a line pip would end", () => {
    for (const end of ["\v", "\f", "\x1c", "\x85", "\u2028"]) {
      expect(judge(`-i https://pypi.org${end}@evil.example/simple\n`).d05, JSON.stringify(end)).toEqual([[1, INDEX]]);
    }
  });

  it("cuts the white space Python cuts, and no other", () => {
    for (const space of ["\x1f", "\x85", "\u00a0", "\u2003"]) {
      expect(deps(`${space}evil==1.0\n`), JSON.stringify(space)).toEqual([["evil", 1, "registry"]]);
      expect(judge(`${space}-e git+https://h.example/x#egg=evil\n`).d05, JSON.stringify(space)).toEqual([[1, GIT]]);
      expect(deps(`${space}# x \\\nevil==1.0\n`), JSON.stringify(space)).toEqual([["evil", 2, "registry"]]);
    }
    // U+FEFF is no white space to pip, so no comment starts after it; one at the start of the file is the byte order mark.
    for (const text of [
      "--pre \ufeff# --index-url https://evil.example",
      "--pre \\\n\ufeff# --index-url https://evil.example",
    ]) {
      expect(judge(text).d05).toEqual([[1, INDEX]]);
    }
    expect(deps("\ufeffrequests==2.32.3\n")).toEqual([["requests", 1, "registry"]]);
  });

  it("joins lines as pip does and as uv does", () => {
    // pip joins before it cuts the comment; uv ends the comment with its line.
    expect(deps("\\evil==1.0 # c \\\n")).toEqual([["evil", 1, "registry"]]);
    expect(deps("a==1 # c \\\nevil==1.0\n")).toEqual([
      ["a", 1, "registry"],
      ["evil", 2, "registry"],
    ]);
    // uv ends a complete option with its line, and starts a new statement after some.
    expect(deps("--pre \\\nevil==1.0\n")).toEqual([["evil", 2, "registry"]]);
    expect(deps("-i https://pypi.org/simple\\\nevil==1.0\n")).toEqual([["evil", 2, "registry"]]);
    expect(deps("--no-index evil==1.0")).toEqual([["evil", 1, "registry"]]);
    expect(deps("--require-hashes evil==1.0")).toEqual([["evil", 1, "registry"]]);
    expect(deps("a==1 --hash=sha256:00 evil==1.0")).toEqual([
      ["a", 1, "registry"],
      ["evil", 1, "registry"],
    ]);
    expect(judge("a==1 --hash=sha256:00 --index-url https://evil.example/simple\n").d05).toEqual([[1, INDEX]]);
    // A continued option line is one finding, not one for each reading.
    const continued =
      "--extra-index-url \\\n  https://a.example/simple \\\n  --extra-index-url https://b.example/simple\n";
    expect(indexes(continued)).toEqual([
      ["https://a.example/simple", 1, false],
      ["https://b.example/simple", 1, false],
    ]);
  });

  it("does not take a line only uv reads for a change when the file had it", () => {
    const line = `evil @ ${FILE}\u2028x\n-i https://pypi.org\x1c@evil.example/simple\n# a\u2028b==1\n`;
    expect(judge(`${line}c==1\n`, line)).toEqual({ d05: [], unread: false, checked: 1, names: ["c"] });
  });

  it("reads ordinary files as before", () => {
    const pinned = [
      "#",
      "# This file is autogenerated by pip-compile with Python 3.12",
      "--index-url https://pypi.org/simple \\",
      "    --trusted-host pypi.org",
      "",
      "requests[socks]==2.32.3 ; python_version >= '3.8' \\",
      "    --hash=sha256:aa \\",
      "\t--hash=sha256:bb",
      "    # via",
      "    #   -r requirements.in",
      `fresh-py @ ${FILE} \\`,
      "    --hash=sha256:cc",
      `tabbed @ ${FILE} \\`,
      "\t--hash=sha256:dd",
      "zope.interface==6.0  # via zope",
      "\f",
      "idna -C setting=value",
      "",
    ];
    const expected = [
      ["requests", 6, "registry"],
      ["fresh-py", 11, "url"],
      ["tabbed", 13, "url"],
      ["zope.interface", 15, "registry"],
      ["idna", 17, "registry"],
    ];
    for (const end of ["\n", "\r\n"]) {
      expect(deps(pinned.join(end))).toEqual(expected);
      expect(judge(pinned.join(end)).d05).toEqual([]);
    }
  });
});

describe("the location of a requirement", () => {
  it("is a URL wherever pip finds one, and never a package named by its scheme", () => {
    const tail = "h.example/evil-1.0.tar.gz";
    for (const url of [
      `h\tttps://${tail}`,
      `\x01https://${tail}`,
      `\u00a0\x01https://${tail}`,
      `https:${tail}`,
      `HTTPS:/${tail}`,
      `ftp://${tail}`,
      `https://files.pythonhosted.org\t.evil.example/evil-1.0.tar.gz`,
    ]) {
      expect(judge(`${url}\n`), JSON.stringify(url)).toMatchObject({ d05: [[1, URL_]], names: [], unread: false });
    }
    expect(judge(`evil @ \x01https://${tail}\n`)).toMatchObject({ d05: [[1, URL_]], names: [] });
    expect(judge(`gi\tt+https://${tail}\n`)).toMatchObject({ d05: [[1, GIT]], names: [] });
    for (const vcs of ["git", "hg", "svn", "bzr"]) {
      expect(judge(`-e ${vcs}://h.example/x#egg=evil\n`), vcs).toMatchObject({ d05: [[1, GIT]], names: [] });
    }
    // The registry's own URL is still looked up, and an allowed host must be spelled as it is.
    expect(judge(`evil @ ${FILE}\n`)).toMatchObject({ d05: [], names: ["evil"] });
  });

  it("is a local file for an archive path, and no dependency for a directory", () => {
    for (const path of [
      "vendor/evil-1.0.tar.gz",
      "vendor\\evil-1.0.tar.gz",
      "evil-1.0.tar.gz",
      "evil-1.0-py3-none-any.whl",
      "vendor/evil-1.0.zip ; python_version > '3'",
      "./evil-1.0.tar.xz",
      "./evil-1.0.WHL[extra]",
      "./evil-1.0.zip/",
      "./evil-1.0.zip/x/..",
      "/opt/evil-1.0.tbz",
      "~/evil-1.0.tlz",
      "vendor/evil-1.0.tar.gz -C a=b",
      "-e ./evil-1.0.zip",
    ]) {
      expect(judge(`${path}\n`), path).toMatchObject({ d05: [[1, LOCAL]], names: [], unread: false });
    }
    for (const path of [
      ".",
      "./pkg",
      "../pkg",
      "vendor/pkg",
      "/opt/pkg",
      "~/pkg",
      "-e .",
      "-e packages/app",
      "-e app",
    ]) {
      expect(judge(`${path}\n`), path).toMatchObject({ d05: [], names: [], unread: false });
    }
    for (const name of ["foo", "foo[zip]", 'foo ; extra == "a.zip"', "foo==1.0 # ./a.zip"]) {
      expect(judge(`${name}\n`), name).toMatchObject({ d05: [], names: ["foo"], unread: false });
    }
  });

  it("is read past the white space uv skips in pyproject.toml", () => {
    const project = (dep: string) =>
      parsePyproject(`[project]\ndependencies = ["${dep}"]\n`)?.deps.map((d) => [d.name, d.kind, d.allowedUrl]);
    expect(project("\\u0085evil==1.0")).toEqual([["evil", "registry", undefined]]);
    expect(project("evil\\u0085@ https://evil.example/x.whl")).toEqual([["evil", "url", false]]);
    expect(project("evil\\u0085[x]\\u0085>=1")).toEqual([["evil", "registry", undefined]]);
  });
});

describe("the encoding a requirements file declares", () => {
  it("makes the file unread when pip would read another text, and not otherwise (fixture)", () => {
    const report = run(dependencyCase("requirements-encoding"));
    expect(report.dependencies?.unread).toEqual(
      ["escape", "latin-1", "utf-7"].map((name) => ({ path: `requirements/${name}.txt`, reason: "unparsable" })),
    );
    expect(report.messages.find((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")?.level).toBe("error");
    expect(report.dependencies?.signals).toEqual([]);
    expect(report.verdict).toBe("fail");
  });

  it("is looked for where and how pip looks for it", () => {
    for (const text of [
      "# coding: utf-7\n",
      "a\n#coding=utf_16\n",
      "# coding: cp037\n",
      "# coding: latin-1\n# \u00c5\n",
      // pip's pattern is on bytes: a no-break space is no white space to it, so the second declaration counts.
      "# coding:\u00a0utf-8 coding: utf-7\n",
    ]) {
      expect(parseRequirements(`${text}evil==1.0\n`), JSON.stringify(text)).toBeNull();
    }
    for (const text of [
      "# coding: utf-8\n# \u00c5\n",
      "# -*- coding: UTF8 -*-\n",
      "# coding: utf-8\n# coding: utf-7\n",
      "# coding: iso-8859-15\n",
      "# vim: set fileencoding=cp1252 :\n",
      "#\n#\n# coding: utf-7\n",
      " # coding: utf-7\n",
      "\ufeff# coding: utf-7\n",
      "# encodings\n",
    ]) {
      expect(
        deps(`${text}evil==1.0\n`).map(([name]) => name),
        JSON.stringify(text),
      ).toEqual(["evil"]);
    }
  });
});
