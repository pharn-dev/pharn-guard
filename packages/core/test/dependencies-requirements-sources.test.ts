import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { parseRequirements } from "../src/dependencies/pythonManifest.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// What a line of a requirements file installs, and from where, when only one tool sees it or the run decides it. Every
// pip reading here was checked with the parsers of pip 23.2.1, 25.0.1 and 26.3, every uv one with the source of its
// uv-requirements-txt and uv-pep508 crates.

const GIT = "declared from a git repository";
const LOCAL = "declared from a local file";
const INDEX = "adds a package index outside the allowed registries";
const INCLUDE = "includes a requirements file outside the allowed registries";
const VARIABLE = "an environment variable, so the file does not say what is installed";

/** The findings of a case by file (line, detail and name), and the names its lookups would send. */
const judge = (input: CheckInput) => {
  const report = run(input);
  expect(report.dependencies?.unread).toBeUndefined();
  const found: Record<string, Array<[number | null, string, string | null]>> = {};
  for (const s of report.dependencies?.signals ?? []) {
    expect(s.id).toBe("D05");
    const file = s.path.replace(/^requirements\//, "").replace(/\.txt$/, "");
    found[file] ??= [];
    found[file].push([s.line, s.detail, s.name ?? null]);
  }
  const names = planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup", ...(input.dependencySettings ?? {}) }),
  )?.planned.map((p) => p.name);
  return { found, names, verdict: report.verdict };
};

/** The input of a change of requirements.txt alone. */
const change = (head: string, base = ""): CheckInput => ({
  ...dependencyCase("requirements-variables"),
  diff: {
    text: "diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1 +1 @@\n-a\n+b\n",
  },
  repoFiles: ["requirements.txt"],
  dependencySources: {
    base: { files: [{ path: "requirements.txt", text: base }], dropped: [] },
    head: { files: [{ path: "requirements.txt", text: head }], dropped: [] },
  },
});

describe("an environment variable in a requirements file", () => {
  it("is D05 wherever it can decide the package, its source or an option, and nowhere else (fixture)", () => {
    const { found, names, verdict } = judge(dependencyCase("requirements-variables"));
    expect(found).toEqual({
      name: [[2, `declared with ${VARIABLE}`, null]],
      "name-part": [[1, `declared with ${VARIABLE}`, null]],
      version: [[1, `declared with ${VARIABLE}`, "fresh-version"]],
      location: [[1, `declared with ${VARIABLE}`, "fresh-location"]],
      path: [[1, `declared with ${VARIABLE}`, null]],
      editable: [[1, `declared with ${VARIABLE}`, null]],
      option: [[1, `declared with ${VARIABLE}`, null]],
      word: [[1, `declared with ${VARIABLE}`, null]],
      include: [[1, INCLUDE, null]],
      constraint: [[1, INCLUDE, null]],
      "index-path": [[1, `adds a package index with ${VARIABLE}`, null]],
      // Judged by the URL as written, as before: it has a user name, or a host no list allows.
      "control-credentials": [[1, INDEX, null]],
      "control-index-host": [[1, INDEX, null]],
    });
    // A name the variable is part of is sent to no registry.
    expect(names).toEqual(["fresh-location", "fresh-marker", "fresh-version", "idna", "requests"]);
    expect(verdict).toBe("fail");
  });

  it("gives an index URL on a host the run allows no pass, and a line that was there no finding", () => {
    const allowed = { dependencySettings: { allowedHosts: ["pypi.corp.example"] } };
    const path = "--extra-index-url https://pypi.corp.example/${PART}/simple\n";
    expect(judge({ ...change(path), ...allowed }).found).toEqual({
      requirements: [[1, `adds a package index with ${VARIABLE}`, null]],
    });
    expect(judge({ ...change("x @ https://pypi.corp.example/${PART}/x-1.0.tar.gz\n"), ...allowed }).found).toEqual({
      requirements: [[1, `declared with ${VARIABLE}`, "x"]],
    });
    const lines = `${path}\${NAME}==1\n-r \${LIST}\n-e \${ROOT}/x\n--pre \${WORD}\n`;
    expect(judge(change(`${lines}idna==3.7\n`, lines))).toMatchObject({ found: {}, names: ["idna"] });
  });

  it("counts in an option of pip's that uv takes for a part of the URL, and not after a name", () => {
    for (const source of ["foo @ git+https://h.example/org/foo", "git+https://h.example/org/foo", "./foo"]) {
      expect(judge(change(`${source} -C \${PART}\n`, `${source}\n`)).found, source).toEqual({
        requirements: [[1, `declared with ${VARIABLE}`, source.startsWith("foo") ? "foo" : null]],
      });
    }
    expect(judge(change("foo==1.0 -C setting=${PART}\n")).found).toEqual({});
  });

  it("is only the form pip and uv fill in", () => {
    for (const text of ["$NAME/pkg", "./%NAME%", "./${name}", "./${NAME-x}", "./${}", "./$(NAME)", "./{{ name }}"]) {
      expect(judge(change(`${text}\n`)).found, text).toEqual({});
    }
    for (const text of ["./${1}", "./${_}", "./${A}${b}", "./${a}${B}"]) {
      expect(Object.keys(judge(change(`${text}\n`)).found), text).toEqual(["requirements"]);
    }
  });
});

describe("a statement of a requirements file only one tool reads", () => {
  it("is judged where uv ends a statement, a value or a hash and pip does not (fixture)", () => {
    const { found, names, verdict } = judge(dependencyCase("requirements-uv-statements"));
    expect(found).toEqual({
      "hash-joined": [[2, GIT, "evil"]],
      "hash-end": [[2, GIT, "evil"]],
      "hash-value": [[2, GIT, "evil"]],
      "option-after-hash": [[3, GIT, "evil"]],
      "option-after-flag": [[3, GIT, "evil"]],
      "option-no-value": [[2, INDEX, null]],
      "editable-hash": [[1, GIT, "evil"]],
      "index-rest": [[1, INDEX, null]],
      "links-rest": [[1, INDEX, null]],
      "links-empty": [[1, INDEX, null]],
      "include-url": [[1, INCLUDE, null]],
    });
    expect(names).toEqual(["a", "idna", "requests", "sha256"]);
    expect(verdict).toBe("fail");
  });

  it("goes on after a line uv refuses, and past the lines pip joins to it", () => {
    const deps = (text: string) => parseRequirements(text)?.deps.map((d) => d.name);
    const hidden = "a==1 --hash=sha256:00 evil==1.0\n";
    expect(deps(`b==1 --config-settings=x=y\n${hidden}`)).toEqual(["b", "a", "evil"]);
    expect(deps(`b==1 --global-option=x \\\n  c==1\n${hidden}`)).toEqual(["b", "a", "evil"]);
    expect(deps("--extra-index-url \\\n  https://pypi.org/simple \\\n  --pre\na==1\n")).toEqual(["a"]);
  });

  it("takes an included file at a URL on an allowed host for what it is", () => {
    const include = "-c https://pypi.corp.example/constraints.txt\n";
    expect(judge(change(include)).found).toEqual({ requirements: [[1, INCLUDE, null]] });
    const allowed = { dependencySettings: { allowedHosts: ["pypi.corp.example"] } };
    expect(judge({ ...change(include), ...allowed }).found).toEqual({});
    // An index the base had is no included file.
    const index = "--extra-index-url https://pypi.corp.example/constraints.txt\n";
    expect(judge(change(`${index}${include}`, index)).found).toEqual({ requirements: [[2, INCLUDE, null]] });
    // One in the repository is read itself (dependencies-requirements-includes.test.ts), one outside it cannot be.
    expect(judge(change("-r base.txt\n")).found).toEqual({});
    const outside = "includes a requirements file outside the repository";
    for (const local of ["-c ../constraints.txt", "-r file:base.txt", "-r C:/base.txt"]) {
      expect(judge(change(`${local}\n`)).found, local).toEqual({ requirements: [[1, outside, null]] });
    }
  });
});

describe("a local archive in a requirements file", () => {
  it("is one path to uv, also with a word in it that is an option to pip", () => {
    expect(judge(change("./evil -C a.zip\n")).found).toEqual({ requirements: [[1, LOCAL, null]] });
    for (const text of ["./evil -C a=b", "requests -C a=b.zip", "requests==2.32.3 -C a.zip"]) {
      expect(judge(change(`${text}\n`)).found, text).toEqual({});
    }
  });

  it("is found at the end of the path either tool takes, and a directory or a name is none (fixture)", () => {
    const { found, names, verdict } = judge(dependencyCase("requirements-local-archives"));
    const archives = ["semicolon", "brackets", "dash", "config", "at", "at-plus", "extras"];
    expect(found).toEqual({
      ...Object.fromEntries(archives.map((file) => [file, [[1, LOCAL, null]]])),
      fragment: [[1, LOCAL, "evil"]],
    });
    expect(names).toEqual(["fresh-name", "idna", "requests"]);
    expect(verdict).toBe("fail");
  });
});

describe("a change of a requirements file the base makes hard to compare", () => {
  it("passes when it saves as UTF-8 a file that declared another encoding, and judges what it adds (fixture)", () => {
    expect(judge(dependencyCase("requirements-encoding-repair"))).toMatchObject({
      found: {},
      names: ["fresh-name", "idna"],
    });
    const text = "# coding: latin-1\n# \u00e9\na==1\n";
    expect(parseRequirements(text)).toBeNull();
    expect(parseRequirements(text, true)?.deps.map((d) => d.name)).toEqual(["a"]);
  });

  it("reports a line whose source changed in any part, whatever else the file lists under the name (fixture)", () => {
    const { found, names } = judge(dependencyCase("requirements-same-source"));
    const line = (detail: string): [[number, string, string | null]] => [[1, detail, "foo"]];
    expect(found).toEqual({
      twice: line(GIT),
      "twice-tab": line(GIT),
      "twice-variable": line(`declared with ${VARIABLE}`),
      once: line(GIT),
      extras: line(`declared with ${VARIABLE}`),
      marker: line(`declared with ${VARIABLE}`),
      variable: line(`declared with ${VARIABLE}`),
      "constraint-to-requirement": [[1, INCLUDE, null]],
      "pyproject.toml": [[5, GIT, "foo"]],
    });
    expect(names).toEqual(["idna"]);
  });

  it("compares what uv takes for a part of the URL after an option of pip's, and white space as Python has it", () => {
    const line = "git+https://h.example/org/foo@v1#egg=foo";
    for (const more of [" -C x&subdirectory=evil", " -C x#subdirectory=evil", " -C x?y", " -C x@evil"]) {
      expect(judge(change(`${line}${more}\n`, `${line}\n`)).found, more).toEqual({
        requirements: [[1, GIT, null]],
      });
    }
    expect(judge(change(`${line} -C x=y\n`, `${line}\n`)).found).toEqual({});
    const reference = "foo @ git+https://h.example/org/foo";
    expect(judge(change(`${reference}\ufeff\n`, `${reference}\n`)).found).toEqual({ requirements: [[1, GIT, "foo"]] });
    expect(judge(change(`${reference}\u0085\n`, `${reference}\n`)).found).toEqual({});
  });

  it("takes a word that names no codec for prose, as Python does, and every codec for one", () => {
    for (const word of ["Ann", "claude", "see", "style", "macos", "hexagonal"]) {
      expect(parseRequirements(`# pair-coding: ${word}\na==1 # \u00e9\n`), word).not.toBeNull();
    }
    for (const word of ["unicode_escape", "raw-unicode-escape", "punycode", "hz", "EBCDIC-CP-US", "mbcs", "rot13"]) {
      expect(parseRequirements(`# coding: ${word}\na==1\n`), word).toBeNull();
    }
    expect(parseRequirements("# coding: gbk\na==1\n")).not.toBeNull();
    expect(parseRequirements("# coding: gbk\na==1 # \u00e9\n")).toBeNull();
  });

  it("reports no line it did not touch when a name is listed once per marker, and the one it adds (fixture)", () => {
    expect(judge(dependencyCase("requirements-repeated-name"))).toMatchObject({
      found: { new: [[1, GIT, "fresh-other"]] },
      names: ["idna"],
    });
  });
});
