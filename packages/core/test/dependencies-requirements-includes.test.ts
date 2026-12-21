import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { planDependencyLookups } from "../src/dependencies/check.js";
import { requirementGraph } from "../src/dependencies/requirementIncludes.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSources } from "../src/testSources.js";
import { decodeRequirementsText } from "../src/testSourceText.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// The files a requirements file includes with `-r` or `-c` under a name of their own (`deps.in`) are judged like it. The
// fixtures hold every file node-io would read: an untouched one is the same on both sides.

const GIT = "declared from a git repository";
const URL_ = "declared from a URL outside the allowed registries";
const INDEX = "adds a package index outside the allowed registries";
const OUTSIDE = "includes a requirements file outside the repository";
const FIELD = "declared with a field the build backend fills in, so the file does not say what is installed";
const URL_NAMED = "a committed path named like a URL, which pip and uv read instead of the index";

const d05 = (input: CheckInput) => {
  const signals = run(input).dependencies?.signals ?? [];
  expect(signals.every((s) => s.id === "D05")).toBe(true);
  return signals.map((s) => [s.path, s.line, s.detail, s.name ?? null]);
};
const names = (input: CheckInput) =>
  planDependencyLookups(
    parseUnifiedDiff((input.diff as { text: string }).text),
    input.dependencySources as TestSources,
    input.repoFiles,
    resolveDependencySettings({ input: "lookup" }),
  )?.planned.map((p) => p.name);

type Side = { files: Array<{ path: string; text: string }>; dropped: Array<{ path: string; reason: string }> };
/** The case with the files of its HEAD side edited. */
const edited = (name: string, edit: (side: Side) => Side): CheckInput => {
  const input = dependencyCase(name);
  const sources = input.dependencySources as unknown as { base: Side; head: Side };
  return { ...input, dependencySources: { base: sources.base, head: edit(sources.head) } as unknown as TestSources };
};
const dropping =
  (path: string, reason: string) =>
  (side: Side): Side => ({ files: side.files.filter((f) => f.path !== path), dropped: [{ path, reason }] });

describe("a file a requirements file includes", () => {
  it("is judged when only it changed, also inside another and in a cycle, and not when nothing includes it (fixture)", () => {
    const input = dependencyCase("requirements-includes/changed");
    expect(d05(input)).toEqual([
      ["limits.cfg", 3, URL_, "held"],
      ["nested/more.in", 3, GIT, "evil"],
      ["nested/more.in", 4, INDEX, null],
    ]);
    // A constraints file installs nothing by itself, so its names are not sent; what it includes with `-r` is installed.
    expect(names(input)).toEqual(["fresh-dep", "fresh-nested"]);
    expect(run(input)).toMatchObject({ verdict: "fail", dependencies: { checked: 6 } });
  });

  it("is judged as a whole when the change adds its include, and only for what is new when it was there (fixture)", () => {
    const input = dependencyCase("requirements-includes/added");
    expect(d05(input)).toEqual([["tools.in", 2, GIT, "tool-git"]]);
    // limits.cfg was a constraints file; `-r` makes it install what it lists. A file not in the repository says nothing.
    expect(names(input)).toEqual(["fresh-kept", "fresh-limit", "fresh-tool"]);
  });

  it("is judged when it has the name of another manifest or a lockfile, and not when nothing includes it (fixture)", () => {
    const input = dependencyCase("requirements-includes/other-names");
    const paths = ["conf/poetry.lock", "conf/pyproject.toml", "conf/uv.lock"];
    expect(d05(input)).toEqual(
      paths.flatMap((path) => [
        [path, 2, GIT, "evil"],
        [path, 3, INDEX, null],
      ]),
    );
    expect(run(input)).toMatchObject({ verdict: "fail", dependencies: { signals: { length: 6 } } });
    expect(run(input).dependencies?.unread).toBeUndefined();
  });

  it("is judged beside a renamed yarn lockfile and a pnpm lockfile, whose names share the limit of the lookups (fixture)", () => {
    const input = dependencyCase("requirements-includes/beside-lockfiles");
    expect(run(input).dependencies).toMatchObject({
      signals: [{ id: "D05", path: "deps.in", line: 3, name: "source" }],
      unread: [{ path: ".yarnrc.yml", reason: "unparsable" }],
    });
    const plan = planDependencyLookups(
      parseUnifiedDiff((input.diff as { text: string }).text),
      input.dependencySources as TestSources,
      input.repoFiles,
      resolveDependencySettings({ input: "lookup" }),
    );
    // 30 npm packages and 31 Python ones: a name in two files counts once, and one in both registries once for each.
    const asked = plan?.planned.map(({ ecosystem, name }) => `${ecosystem}:${name}`) ?? [];
    expect([asked.length, new Set(asked).size, plan?.overCap]).toEqual([50, 50, 11]);
    expect(asked.filter((name) => name.endsWith(":npm-00"))).toEqual(["npm:npm-00", "pypi:npm-00"]);
    // Every place of a name that is asked for once is a finding.
    const lookups = { headTime: null, results: [{ ecosystem: "pypi", name: "py-00", outcome: "not-found" }] } as const;
    const report = run({
      ...input,
      dependencySettings: { input: "lookup" },
      dependencyLookups: { ...lookups, results: [...lookups.results] },
    });
    expect(report.dependencies?.signals.filter((s) => s.id === "D01").map((s) => [s.path, s.line])).toEqual([
      ["deps.in", 4],
      ["more.in", 1],
    ]);
  });

  it("is D05 outside the repository, where nothing can be read, when the include is new (fixture)", () => {
    const expected = [3, 4, 5, 6].map((line) => ["app/requirements.txt", line, OUTSIDE, null]);
    expect(d05(dependencyCase("requirements-includes/outside"))).toEqual(expected);
    // A path below a submodule, which git has no blob for, is in another repository.
    const below = edited("requirements-includes/outside", (side) => ({
      ...side,
      files: side.files.map((f) => ({ ...f, text: f.text.replace("C:/requirements.txt", "vendor/x/deps.in") })),
    }));
    expect(d05(below)).toEqual(expected.slice(0, 3));
    const sources = below.dependencySources as unknown as { base: Side; head: Side };
    const submodule = {
      base: sources.base,
      head: { ...sources.head, dropped: [{ path: "app/vendor", reason: "missing", submodule: true }] },
    } as unknown as TestSources;
    expect(d05({ ...below, repoFiles: [...below.repoFiles, "app/vendor"], dependencySources: submodule })).toEqual(
      expected,
    );
  });

  it("fails the check when it could not be read", () => {
    for (const reason of ["over-file-cap", "too-large", "binary", "unsafe-path"]) {
      const report = run(edited("requirements-includes/changed", dropping("deps.in", reason)));
      expect(report.dependencies?.unread, reason).toEqual([{ path: "deps.in", reason }]);
      expect(report.messages.find((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")?.level, reason).toBe("error");
    }
    // The message gives the caps of the included files, not those of the touched manifests.
    const { messages } = run(edited("requirements-includes/changed", dropping("deps.in", "over-file-cap")));
    expect(messages.find((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")?.text).toContain(
      "`deps.in` (over-file-cap: past the 10000-file cap for included requirements files, or more than 10 includes deep)",
    );
  });

  it("names any file it reaches without its text, touched or not: what that one includes is not known", () => {
    for (const reason of ["over-total-cap", "binary"]) {
      const report = run(edited("requirements-includes/changed", dropping("requirements.txt", reason)));
      expect(report.dependencies?.unread, reason).toEqual([{ path: "requirements.txt", reason }]);
      expect(report.verdict, reason).toBe("fail");
    }
    // Nobody read it: a git call failed.
    const gone = edited("requirements-includes/changed", (side) => ({
      ...side,
      files: side.files.filter((f) => f.path !== "nested/more.in"),
    }));
    expect(run(gone).dependencies?.unread).toEqual([{ path: "nested/more.in", reason: "missing" }]);
  });

  it("sends no name of a file with a line pip takes for no requirement, judges its sources and fails the check", () => {
    const included = (text: string, constraint = false): CheckInput => {
      const requirements = `${constraint ? "-c" : "-r"} conf/keys.env\n`;
      const keys = { path: "conf/keys.env", text };
      return {
        ...dependencyCase("requirements-includes/changed"),
        diff: {
          text: "diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -0,0 +1 @@\n+x\n",
        },
        repoFiles: ["conf/keys.env", "requirements.txt"],
        dependencySources: {
          base: { files: [{ path: "requirements.txt", text: "" }], dropped: [] },
          head: { files: [keys, { path: "requirements.txt", text: requirements }], dropped: [] },
        },
      };
    };
    for (const line of [
      "TOKEN=abc",
      "export TOKEN",
      "TOKEN: abc",
      "_TOKEN",
      "TOKEN.",
      "{",
      '"token"',
      "a b==1",
      "x=>1",
    ]) {
      const input = included(`corp-name==1.0\n${line}\nforked @ git+https://h.example/x\n`);
      expect(names(input), line).toEqual([]);
      expect(d05(input), line).toEqual([["conf/keys.env", 3, GIT, "forked"]]);
      expect(run(input), line).toMatchObject({
        dependencies: { unread: [{ path: "conf/keys.env", reason: "unparsable" }] },
        verdict: "fail",
      });
    }
    const plain =
      "a==1\nb[x] >= 2 ; python_version > '3'\nc\nd (>1)\ne~=1.0\nf===1\n./pkg\n--pre\n# note\ng<2 --hash=sha256:00\n";
    expect(names(included(plain))).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(names(included(plain, true))).toEqual([]);
    // A line pip reads in another way than uv is no way to stop the lookups either.
    for (const line of [
      "h_ ; python_version < '3'",
      "h[i , j] >= 1",
      "h (>=1,<2) ; extra == 'x'",
      "h==1 -C a=b",
      ".[dev]",
    ]) {
      expect(names(included(`${line}\nfresh==1\n`)), line).toContain("fresh");
      expect(run(included(`${line}\nfresh==1\n`)).dependencies?.unread, line).toBeUndefined();
    }
    for (const line of ["# a\fno requirement", "# a\u2028no requirement", "h==1 --hash\nsha256:00"]) {
      expect(run(included(`${line}\nfresh==1\n`)).verdict, line).toBe("fail");
    }
  });

  it("is compared with its own text at the merge base when the change renames it", () => {
    const old = "old @ git+https://h.example/old\n";
    const input: CheckInput = {
      ...dependencyCase("requirements-includes/changed"),
      diff: {
        text: [
          "diff --git a/deps.in b/parts.in\nsimilarity index 60%\nrename from deps.in\nrename to parts.in\n--- a/deps.in\n+++ b/parts.in\n@@ -1 +1,2 @@\n old @ git+https://h.example/old\n+fresh==1.0\n",
          "diff --git a/requirements.txt b/requirements.txt\n--- a/requirements.txt\n+++ b/requirements.txt\n@@ -1 +1 @@\n--r deps.in\n+-r parts.in\n",
        ].join(""),
      },
      repoFiles: ["parts.in", "requirements.txt"],
      dependencySources: {
        base: {
          files: [
            { path: "deps.in", text: old },
            { path: "requirements.txt", text: "-r deps.in\n" },
          ],
          dropped: [],
        },
        head: {
          files: [
            { path: "parts.in", text: `${old}fresh==1.0\n` },
            { path: "requirements.txt", text: "-r parts.in\n" },
          ],
          dropped: [],
        },
      },
    };
    expect(d05(input)).toEqual([]);
    expect(names(input)).toEqual(["fresh"]);
  });
});

describe("a requirements file that is a symbolic link", () => {
  it("is judged as the file it leads to, and is unread when it leads to nothing in the repository", () => {
    const link = (target: string): CheckInput => ({
      ...dependencyCase("requirements-includes/changed"),
      diff: {
        text: `diff --git a/app/requirements.txt b/app/requirements.txt\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/app/requirements.txt\n@@ -0,0 +1 @@\n+${target}\n\\ No newline at end of file\n`,
      },
      repoFiles: ["app/requirements.txt", "deps.cfg", "requirements.txt"],
      dependencySources: {
        base: { files: [], dropped: [] },
        head: {
          files: [
            { path: "app/requirements.txt", text: target },
            { path: "deps.cfg", text: "evil @ git+https://h.example/x\n" },
            { path: "requirements.txt", text: "known @ git+https://h.example/x\n" },
          ],
          dropped: [],
        },
      },
    });
    // A file the check judges by its own name is judged when it changes.
    expect(run(link("../requirements.txt")).dependencies).toMatchObject({ signals: [] });
    expect(run(link("../requirements.txt")).dependencies?.unread).toBeUndefined();
    expect(d05(link("../deps.cfg"))).toEqual([["deps.cfg", 1, GIT, "evil"]]);
    for (const target of ["/etc/requirements.txt", "../../requirements.txt", "missing"]) {
      expect(run(link(target)).dependencies?.unread, target).toEqual([
        { path: "app/requirements.txt", reason: "unsafe-path" },
      ]);
    }
  });
});

describe("where an include leads", () => {
  /**
   * The included files of a new requirements file with one include, in a repository of `files`; a link has a target.
   * `unread` when the include cannot be followed for certain.
   */
  const leads = (from: string, file: string, files: Record<string, string | { link: string }>) => {
    const head = Object.entries({ [from]: `-r '${file}'\n`, ...files }).map(([path, content]) =>
      typeof content === "string" ? { path, text: content } : { path, text: content.link, link: true as const },
    );
    const paths = head.map(({ path }) => path);
    const diff = [{ path: from, oldPath: from, status: "added" as const, addedLines: [1] }];
    const sources = { base: { files: [], dropped: [] }, head: { files: head, dropped: [] } };
    const graph = requirementGraph(diff, paths, sources);
    if (graph.unread.length > 0) {
      expect(graph.unread).toEqual([{ path: from, reason: "unsafe-path" }]);
      return "unread";
    }
    return graph.outside.length > 0 ? "outside" : graph.included.map(({ path }) => path);
  };

  it("is followed from the directory of the file that has it, inside the tracked files", () => {
    const files = { "a/b/deps.in": "", "deps.in": "", "a\\odd.in": "" };
    expect(leads("a/b/requirements.txt", "deps.in", files)).toEqual(["a/b/deps.in"]);
    expect(leads("a/b/requirements.txt", "./x/..//../../deps.in", files)).toEqual(["deps.in"]);
    expect(leads("a/requirements.txt", "b\\deps.in", files)).toEqual(["a/b/deps.in"]);
    expect(leads("requirements.txt", "a\\odd.in", files)).toEqual(["a\\odd.in"]);
    expect(leads("requirements.txt", `${"./".repeat(3000)}deps.in`, files)).toEqual(["deps.in"]);
    for (const file of ["../deps.in", "/deps.in", "\\deps.in", "C:\\deps.in", "file:deps.in", "a/../../x/deps.in"]) {
      expect(leads("requirements.txt", file, files), file).toBe("outside");
    }
    for (const file of ["generated.in", "a", "a/b/..", "~/deps.in", "deps.in/x"]) {
      expect(leads("requirements.txt", file, files), file).toEqual([]);
    }
  });

  it("goes through links as the system does, and as text, where pip versions take one or the other", () => {
    const files = {
      "deps.in": "",
      "sub/deps.in": "",
      "sub/dir/a.in": "",
      l: { link: "sub/dir" },
      "to.in": { link: "l/a.in" },
    };
    expect(leads("requirements.txt", "l/a.in", files)).toEqual(["sub/dir/a.in"]);
    expect(leads("requirements.txt", "to.in", files)).toEqual(["sub/dir/a.in"]);
    expect(leads("requirements.txt", "l/../deps.in", files)).toEqual(["deps.in", "sub/deps.in"]);
    expect(leads("requirements.txt", "l/../../deps.in", { ...files, l: { link: "/etc" } })).toBe("outside");
    expect(leads("requirements.txt", "m/a.in", { ...files, m: { link: "../x" } })).toBe("outside");
  });

  it("is not known at the bound of the links, in a circle or at a name that is no UTF-8, and is never taken for nothing", () => {
    const chain = (length: number, last: string) =>
      Object.fromEntries(
        Array.from({ length }, (_, i) => [`l${i}`, { link: i === length - 1 ? last : `l${i + 1}` }] as const),
      );
    expect(leads("requirements.txt", "l0", { ...chain(40, "deps.in"), "deps.in": "" })).toEqual(["deps.in"]);
    expect(leads("requirements.txt", "l0", { ...chain(41, "deps.in"), "deps.in": "" })).toBe("unread");
    expect(leads("requirements.txt", "l0/a.in", { ...chain(41, "sub"), "sub/a.in": "" })).toBe("unread");
    expect(leads("requirements.txt", "m/a.in", { m: { link: "n" }, n: { link: "m" } })).toBe("unread");
    expect(leads("requirements.txt", "m", { m: { link: `${"./".repeat(3000)}deps.in` }, "deps.in": "" })).toBe(
      "unread",
    );
    // Git's list of the files has U+FFFD for bytes that are no UTF-8, and so does the target of a link.
    const bytes = { "s\ufffd/a.in": "", l: { link: "s\ufffd" } };
    expect(leads("requirements.txt", "l/a.in", bytes)).toBe("unread");
    expect(leads("requirements.txt", "s\ufffd/a.in", bytes)).toBe("unread");
  });

  it("is not changed by what another include found at the bound of the links", () => {
    const links = Array.from({ length: 45 }, (_, i) => ({
      path: `l${String(i + 1).padStart(2, "0")}`,
      text: i === 44 ? "real.cfg" : `l${String(i + 2).padStart(2, "0")}`,
      link: true as const,
    }));
    const files = [
      { path: "a/requirements.txt", text: "-r ../l01\n" },
      ...links,
      { path: "real.cfg", text: "" },
      { path: "requirements.txt", text: "-r l40\n" },
    ];
    const graph = requirementGraph(
      files.map(({ path }) => ({ path, oldPath: path, status: "added" as const, addedLines: [1] })),
      files.map(({ path }) => path),
      { base: { files: [], dropped: [] }, head: { files, dropped: [] } },
    );
    expect(graph.included.map(({ path }) => path)).toEqual(["real.cfg"]);
    expect(graph.unread).toEqual([{ path: "a/requirements.txt", reason: "unsafe-path" }]);
  });

  it("is the file that has the name in another letter case or form of an accent, and not one of two", () => {
    const files = { "Deps.in": "", "caf\u00e9/a.in": "", "X.in": "", "x.IN": "" };
    expect(leads("requirements.txt", "deps.IN", files)).toEqual(["Deps.in"]);
    expect(leads("requirements.txt", "Cafe\u0301/a.in", files)).toEqual(["caf\u00e9/a.in"]);
    expect(leads("requirements.txt", "X.in", files)).toEqual(["X.in"]);
    expect(leads("requirements.txt", "x.in", files)).toBe("unread");
  });

  // The search runs to its bound (`MAX_STEPS`, 4,000,000 parts of include paths) before it reports the file, about a
  // second of work, and up to 2 s under coverage on a quiet machine. The timeout is a hang ceiling, not a measure, as in
  // the other growth tests: a coverage-instrumented CI runner with every test file running went past the default 5 s.
  it("is followed up to a bound where links make a few files lead to any number of places", { timeout: 60_000 }, () => {
    const loops = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`l${i}`, { link: "." }]));
    const includes = Object.keys(loops)
      .map((name) => `-r ${name}/x.in\n`)
      .join("");
    const files: Record<string, string | { link: string }> = {
      "requirements.txt": "-r x.in\n",
      "x.in": includes,
      ...loops,
    };
    const head = Object.entries(files).map(([path, content]) =>
      typeof content === "string" ? { path, text: content } : { path, text: content.link, link: true as const },
    );
    const graph = requirementGraph(
      [{ path: "requirements.txt", oldPath: "requirements.txt", status: "added", addedLines: [1] }],
      head.map(({ path }) => path),
      { base: { files: [], dropped: [] }, head: { files: head, dropped: [] } },
    );
    expect(graph.unread.map(({ path }) => path)).toEqual(["x.in"]);
  });

  it("is asked of the untouched requirements files only when the change could touch what they include", () => {
    const asked = (path: string, text: string) =>
      requirementGraph(
        [{ path, oldPath: path, status: "modified", addedLines: [1] }],
        [...new Set(["requirements.txt", "dev/requirements.txt", "package.json", path])],
        { base: { files: [{ path, text }], dropped: [] }, head: { files: [{ path, text }], dropped: [] } },
      ).head;
    // An include can name any file, one with the name of a manifest or a lockfile too.
    expect(asked("package.json", "{}")).toEqual(["dev/requirements.txt", "requirements.txt"]);
    expect(asked("requirements.txt", "idna==3.7\n")).toEqual([]);
    expect(asked("requirements.txt", "-r deps.in\n")).toEqual(["dev/requirements.txt"]);
    expect(asked("src/app.py", "")).toEqual(["dev/requirements.txt", "requirements.txt"]);
  });

  it("is read from the bytes pip and uv read, whatever their encoding", () => {
    const text = "-r deps.in\n";
    const bytes = (...units: number[]) => new Uint8Array(units);
    const ascii = [...text].map((c) => c.charCodeAt(0));
    expect(decodeRequirementsText(bytes(...ascii))).toBe(text);
    expect(decodeRequirementsText(bytes(0xff, 0xfe, ...ascii.flatMap((c) => [c, 0])))).toBe(`\ufeff${text}`);
    expect(decodeRequirementsText(bytes(0xfe, 0xff, ...ascii.flatMap((c) => [0, c])))).toBe(`\ufeff${text}`);
    // Latin-1 text and a zero byte hide no include.
    expect(decodeRequirementsText(bytes(0x23, 0xe9, 0, 0x0a, ...ascii))).toBe(`#\ufffd\u0000\n${text}`);
    expect(decodeRequirementsText(bytes(0xff, 0xfe, 0, 0, ...ascii.flatMap((c) => [c, 0, 0, 0])))).toBeNull();
    expect(decodeRequirementsText(bytes(0, 0, 0xfe, 0xff, ...ascii.flatMap((c) => [0, 0, 0, c])))).toBeNull();
  });
});

describe("a requirement string a build backend fills in", () => {
  it("is D05 wherever the field can decide the package or its source, and nowhere else (fixture)", () => {
    const input = dependencyCase("pyproject-fields");
    expect(d05(input)).toEqual([
      ["pyproject.toml", 2, FIELD, null],
      ["pyproject.toml", 10, FIELD, null],
      ["pyproject.toml", 11, FIELD, null],
      ["pyproject.toml", 12, FIELD, "fresh-version"],
      ["pyproject.toml", 13, FIELD, null],
      ["pyproject.toml", 14, FIELD, "fresh-url"],
      ["pyproject.toml", 15, "declared from a local file", "local"],
      ["pyproject.toml", 20, FIELD, null],
    ]);
    // A name the field is part of is sent to no registry.
    expect(names(input)).toEqual(["fresh-plain", "fresh-url", "fresh-version"]);
  });
});

describe("a committed path named like a URL", () => {
  it("is one D05 for each such directory the change adds to, in any case, also with no manifest (fixture)", () => {
    const input = dependencyCase("url-named-path");
    expect(d05(input)).toEqual([
      ["app/HTTP:/pypi.corp.example/simple/x/index.html", null, URL_NAMED, null],
      ["https:/pypi.org/simple/requests/index.html", null, URL_NAMED, null],
    ]);
    expect(run(input).verdict).toBe("fail");
    const controls = (input.diff as { text: string }).text
      .split(/^(?=diff --git )/m)
      .filter((file) => /^diff --git a\/(?:docs|old|src)\//.test(file));
    expect(controls).toHaveLength(3);
    expect(run({ ...input, diff: { text: controls.join("") } }).dependencies).toBeUndefined();
  });
});
