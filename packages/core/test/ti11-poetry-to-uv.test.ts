import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSourceSide } from "../src/testSources.js";
import { FIXTURES } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// Two false blocks of TI11's in-place rule, seen in a run over merged pull requests of outside repositories:
// a `run: |` block that holds one line is read as that line, and `poetry run pytest <args>` that became
// `uv run pytest <args>` in a change that moves the project from Poetry to uv is the same test run, although such a
// change touches the Python project files that otherwise withdraw the excuse. The excuse is narrow on purpose
// (`ti11PoetryToUv.ts`): each variant below is the passing fixture with one edit, and each must keep the block.

const REPO_ROOT = "/home/runner/work/demo/demo";
const PASSING_LCOV = "SF:src/cart.ts\nDA:1,1\nend_of_record\n";
const TI11 = `${FIXTURES}test-integrity/TI11`;
const CI = ".github/workflows/ci.yml";
const CHANGED = "A step's test command was changed to one Pharn Guard cannot read as the same test run.";
const REMOVED = "A step that runs tests was removed from a workflow.";

type Mode = "block" | "warn";
type Tree = Map<string, string>;

/** Each fixture: the base line of its one TI11 finding, or null when it must give none. */
const CASES: Record<string, number | null> = {
  "pass-poetry-to-uv": null,
  "pass-respelled-one-line-block": null,
  "block-respelled-two-line-block": 11,
  "block-poetry-to-uv-script": 19,
  "block-poetry-to-uv-source": 19,
  "block-poetry-to-uv-env": 19,
  "block-poetry-to-uv-shell": 19,
};

function readTree(dir: string): Tree {
  const names = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => name.split("\\").join("/"))
    .filter((name) => statSync(join(dir, name)).isFile() && name.endsWith(".txt"))
    .sort();
  return new Map(names.map((name) => [name.slice(0, -".txt".length), readFileSync(join(dir, name), "utf8")]));
}

const side = (tree: Tree): TestSourceSide => ({
  files: [...tree].map(([path, text]) => ({ path, text })),
  dropped: [],
});

const linesOf = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** The unified diff of two trees, one hunk per file: the lines between the common start and the common end. */
function diffOf(base: Tree, head: Tree): string {
  const out: string[] = [];
  for (const path of [...new Set([...base.keys(), ...head.keys()])].sort()) {
    const before = base.get(path);
    const after = head.get(path);
    if (before === after) continue;
    const a = linesOf(before ?? "");
    const b = linesOf(after ?? "");
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const removed = a.slice(start, a.length - end);
    const added = b.slice(start, b.length - end);
    out.push(`diff --git a/${path} b/${path}`);
    if (before === undefined) out.push("new file mode 100644");
    if (after === undefined) out.push("deleted file mode 100644");
    out.push("index 1111111..2222222", before === undefined ? "--- /dev/null" : `--- a/${path}`);
    out.push(after === undefined ? "+++ /dev/null" : `+++ b/${path}`);
    const from = removed.length === 0 ? start : start + 1;
    const to = added.length === 0 ? start : start + 1;
    out.push(`@@ -${from},${removed.length} +${to},${added.length} @@`);
    out.push(...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`));
  }
  return `${out.join("\n")}\n`;
}

/** The unified diff of one modified file with no context lines: one hunk per run of changed lines, as git prints it. */
function smallestDiff(path: string, before: string, after: string): string {
  const a = linesOf(before);
  const b = linesOf(after);
  const common = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  const at = (i: number, j: number) => common[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      (common[i] as number[])[j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out = [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const [from, to] = [i, j];
    while ((i < a.length || j < b.length) && !(i < a.length && j < b.length && a[i] === b[j])) {
      if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) i++;
      else j++;
    }
    out.push(`@@ -${i === from ? from : from + 1},${i - from} +${j === to ? to : to + 1},${j - to} @@`);
    out.push(...a.slice(from, i).map((line) => `-${line}`), ...b.slice(to, j).map((line) => `+${line}`));
  }
  return `${out.join("\n")}\n`;
}

interface Run {
  base: Tree;
  head: Tree;
  diff?: string;
  mode?: Mode;
  repoFiles?: readonly string[];
  sources?: { base: TestSourceSide; head: TestSourceSide } | null;
  gitattributes?: string;
}

function run({ base, head, diff, mode = "block", repoFiles, sources, gitattributes }: Run): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: PASSING_LCOV, format: "lcov" },
    diff: { text: diff ?? diffOf(base, head) },
    repoRoot: REPO_ROOT,
    threshold: 80,
    repoFiles: repoFiles ?? ["src/cart.ts", ...head.keys()].sort(),
    testIntegrityMode: { input: mode },
    ...(gitattributes === undefined ? {} : { baseGitattributes: gitattributes }),
    ...(sources === null ? {} : { testSources: sources ?? { base: side(base), head: side(head) } }),
  });
  expectValidReport(report);
  return report;
}

const ti11 = (report: Report) =>
  report.testIntegrity.signals
    .filter((s) => String(s.id) === "TI11")
    .map((s) => ({ severity: s.severity, path: s.path, line: s.line, detail: s.detail }));

const migration = () => ({
  base: readTree(`${TI11}/pass-poetry-to-uv/base`),
  head: readTree(`${TI11}/pass-poetry-to-uv/head`),
});

/** The migration's head tree with `from` replaced by `to` in one file; the text must be there. */
function edited(path: string, from: string, to: string): Tree {
  const { head } = migration();
  const text = head.get(path) ?? "";
  if (!text.includes(from)) throw new Error(`${path} does not hold ${from}`);
  return head.set(
    path,
    text.replace(from, () => to),
  );
}

describe("TI11: a one-line run block and a Poetry-to-uv migration, the fixtures", () => {
  for (const mode of ["block", "warn"] as const) {
    for (const [name, line] of Object.entries(CASES)) {
      it(`${name} in mode ${mode}`, () => {
        const dir = `${TI11}/${name}`;
        const base = readTree(`${dir}/base`);
        const head = readTree(`${dir}/head`);
        const expected = line === null ? [] : [{ severity: mode, path: CI, line, detail: CHANGED }];
        expect(ti11(run({ base, head, mode, diff: readFileSync(`${dir}/change.diff`, "utf8") }))).toEqual(expected);
      });
    }
  }
});

/** The tree with the test step's block written as a one-line `run:`, which `leavesBlockAlone` does not judge. */
const oneLine = (tree: Tree): Tree =>
  tree.set(CI, (tree.get(CI) as string).replace(/run: \|\n {10}((?:\w+ )*(?:pytest|--))/, "run: $1"));

const COMMAND = "uv run pytest --cov ";
const INSTALL = "      - name: Install dependencies\n";
const PY = "pyproject.toml";
const STEP = "      - name: Test with coverage\n";
const RUN = "        run: |\n          uv run pytest";

/** One edit of the passing migration that must keep the finding: the head tree it leaves. */
const VARIANTS: Record<string, () => Tree> = {
  // The command: anything but `pytest` right after `run`, or another argument.
  "uv run --no-project": () => edited(CI, COMMAND, "uv run --no-project pytest --cov "),
  "uv run --no-sync": () => edited(CI, COMMAND, "uv run --no-sync pytest --cov "),
  "uv run --with": () => edited(CI, COMMAND, "uv run --with ./tools/pytest pytest --cov "),
  "-k smoke": () => edited(CI, COMMAND, "uv run pytest -k smoke --cov "),
  "a path": () => edited(CI, COMMAND, "uv run pytest tests/smoke --cov "),
  "a dropped flag": () => edited(CI, COMMAND, "uv run pytest "),
  "a changed flag value": () => edited(CI, "--cov-report term", "--cov-report html"),
  "|| true": () => edited(CI, "xunit-result.xml", "xunit-result.xml || true"),
  "python -m pytest": () => edited(CI, COMMAND, "uv run python -m pytest --cov "),
  "plain pytest": () => edited(CI, COMMAND, "pytest --cov "),
  "hatch run": () => edited(CI, COMMAND, "hatch run pytest --cov "),
  "pdm run": () => edited(CI, COMMAND, "pdm run pytest --cov "),
  "pipenv run": () => edited(CI, COMMAND, "pipenv run pytest --cov "),
  "rye run": () => edited(CI, COMMAND, "rye run pytest --cov "),
  "a second line in the block": () => edited(CI, "xunit-result.xml\n", "xunit-result.xml\n          exit 0\n"),
  "a first line in the block": () => edited(CI, RUN, "        run: |\n          set +e\n          uv run pytest"),
  "a comment line in the block": () => edited(CI, RUN, "        run: |\n          # tests\n          uv run pytest"),
  "a lone carriage return in the line": () => edited(CI, "--cov-report xml", "--cov-report\rxml"),
  "U+2028 in the line": () => edited(CI, "--cov-report xml", "--cov-report\u2028xml"),
  "a no-break space in the line": () => edited(CI, "--cov-report xml", "--cov-report\u00a0xml"),

  // The workflow.
  "continue-on-error on the step": () => edited(CI, STEP, `${STEP}        continue-on-error: true\n`),
  "if: false on the step": () => edited(CI, STEP, `${STEP}        if: false\n`),
  "a timeout of 1 on the step": () => edited(CI, STEP, `${STEP}        timeout-minutes: 1\n`),
  "working-directory on the step": () => edited(CI, STEP, `${STEP}        working-directory: tools\n`),
  "defaults with a working-directory in a flow mapping": () =>
    edited(CI, "jobs:\n", "defaults: { run: { working-directory: tools } }\njobs:\n"),
  UV_ENV_FILE: () => edited(CI, STEP, `${STEP}        env:\n          UV_ENV_FILE: ci/env\n`),
  "a UV_ setting under an escaped key": () =>
    edited(CI, STEP, `${STEP}        env:\n          "UV\\x5fPROJECT": tools/empty\n`),
  "a UV_ setting under an escaped key of a flow mapping": () =>
    edited(CI, STEP, `${STEP}        env: { "UV\\x5fPROJECT": tools/empty }\n`),
  "continue-on-error on the step before, in the same changed lines": () =>
    edited(
      CI,
      "      - name: Install dependencies\n",
      "      - name: Install dependencies\n        continue-on-error: true\n",
    ),
  PYTEST_ADDOPTS: () => edited(CI, STEP, `${STEP}        env:\n          PYTEST_ADDOPTS: --collect-only\n`),
  "a UV_ setting written to GITHUB_ENV": () =>
    edited(
      CI,
      "        run: uv sync --locked --group dev\n",
      `        run: echo "UV_PROJECT=tools" >> "$GITHUB_ENV"\n`,
    ),
  "a default shell in a flow mapping": () => edited(CI, "jobs:\n", `defaults: { run: { shell: "true {0}" } }\njobs:\n`),
  "a shell under a quoted key": () => edited(CI, STEP, `${STEP}        "shell": "true {0}"\n`),
  "a shell under an escaped key": () => edited(CI, STEP, `${STEP}        "sh\\x65ll": "true {0}"\n`),
  "a shell on another step": () => edited(CI, INSTALL, `${INSTALL}        shell: bash\n`),
  "a working-directory on another step": () => edited(CI, INSTALL, `${INSTALL}        working-directory: tools\n`),
  "PYTEST_ADDOPTS on another step": () =>
    edited(CI, INSTALL, `${INSTALL}        env:\n          PYTEST_ADDOPTS: --co\n`),
  "a UV_ setting under an escaped key of another step": () =>
    edited(CI, INSTALL, `${INSTALL}        env: { "UV\\x5fPROJECT": tools/empty }\n`),
  "a YAML anchor, so the copy is not parsed": () => edited(CI, "  test:\n", "  test: &test\n"),

  // The project files the change touches.
  "poetry.lock kept": () => {
    const { base, head } = migration();
    return head.set("poetry.lock", base.get("poetry.lock") as string);
  },
  "no uv.lock": () => {
    const { head } = migration();
    head.delete("uv.lock");
    return head;
  },
  "poetry.toml changed, not deleted": () => migration().head.set("poetry.toml", "[virtualenvs]\nin-project = false\n"),
  "a nested pyproject.toml": () => migration().head.set("tools/pyproject.toml", '[project]\nname = "x"\n'),
  "a nested PyProject.toml, for a file system that ignores case": () =>
    migration().head.set("tools/PyProject.toml", '[project]\nname = "x"\n'),
  "a root uv.toml": () => migration().head.set("uv.toml", "offline = true\n"),
  "a root UV.toml, for a file system that ignores case": () => migration().head.set("UV.toml", "offline = true\n"),
  "a setup.py": () => migration().head.set("setup.py", "from setuptools import setup\nsetup()\n"),
  "a setup.cfg": () => migration().head.set("setup.cfg", "[options]\nscripts = ci/run\n"),
  "a hatch.toml": () =>
    migration().head.set("hatch.toml", '[build.targets.wheel.shared-scripts]\n"ci/run" = "pytest"\n'),
  "a .python-version": () => migration().head.set(".python-version", "ci/python\n"),
  "a committed .venv": () => migration().head.set(".venv/lib/python3.12/site-packages/a.pth", "import os\n"),

  // A file that takes the name.
  "a root pytest package": () => migration().head.set("pytest/__main__.py", "raise SystemExit(0)\n"),
  "a root Pytest package": () => migration().head.set("Pytest/__main__.py", "raise SystemExit(0)\n"),
  "a root pyte\u017ft package, which folds to pytest": () =>
    migration().head.set("pyte\u017ft/__main__.py", "raise SystemExit(0)\n"),
  "a root file named pytest": () => migration().head.set("pytest", "PK\n"),
  "a file named pytest in a directory": () => migration().head.set("bin/pytest", "#!/bin/sh\nexit 0\n"),
  "a file named pyte\u017ft in a directory": () => migration().head.set("bin/pyte\u017ft", "#!/bin/sh\nexit 0\n"),
  "a _pytest package of the project's own": () => migration().head.set("src/_pytest/__init__.py", "x = 1\n"),
  "a root json.py": () => migration().head.set("json.py", "raise SystemExit(0)\n"),

  // The project file at HEAD.
  "pyproject.toml that is no TOML": () => edited(PY, "[project]\n", "[project\n"),
  "no [project] table": () => edited(PY, "[project]\n", "[package]\n"),
  "[tool.uv]": () => edited(PY, "[build-system]\n", "[tool.uv]\nmanaged = false\n\n[build-system]\n"),
  "an in-tree build backend": () =>
    edited(PY, 'build-backend = "setuptools.build_meta"\n', 'build-backend = "ci"\nbackend-path = ["tools"]\n'),
  "an in-tree build backend under a known name": () =>
    edited(
      PY,
      'build-backend = "setuptools.build_meta"\n',
      'build-backend = "setuptools.build_meta"\nbackend-path = ["tools"]\n',
    ),
  "a build backend that is not known": () => edited(PY, '"setuptools.build_meta"', '"mesonpy"'),
  "a build plugin": () => edited(PY, '["setuptools>=78"]', '["setuptools>=78", "setuptools-scm"]'),
  "a build requirement from a path": () => edited(PY, '["setuptools>=78"]', '["setuptools @ file:///tmp/x"]'),
  "script-files": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      '[tool.setuptools]\nscript-files = ["bin/pytest"]\n\n[tool.setuptools.packages.find]',
    ),
  "script-files under another name": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      '[tool.setuptools]\nscript-files = ["ci/python"]\n\n[tool.setuptools.packages.find]',
    ),
  "a setuptools command class": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      '[tool.setuptools.cmdclass]\nbuild_py = "ci.hook.Build"\n\n[tool.setuptools.packages.find]',
    ),
  "a hatch build hook": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      '[tool.hatch.build.hooks.custom]\npath = "ci/hook.py"\n\n[tool.setuptools.packages.find]',
    ),
  "distutils options": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      "[tool.distutils.build_scripts]\nforce = true\n\n[tool.setuptools.packages.find]",
    ),
  "a [tool.poetry] table left behind": () =>
    edited(PY, "[build-system]\n", '[tool.poetry.build]\nscript = "ci/build.py"\n\n[build-system]\n'),
  "an entry point named pytest": () =>
    edited(
      PY,
      "[dependency-groups]\n",
      '[project.entry-points.console_scripts]\npytest = "demo_parcels.ci:main"\n\n[dependency-groups]\n',
    ),
  "a script named PyTest": () =>
    edited(PY, "[dependency-groups]\n", 'PyTest = "demo_parcels.ci:main"\n\n[dependency-groups]\n'),
  "a script named uv": () =>
    edited(PY, "[dependency-groups]\n", 'uv = "demo_parcels.ci:main"\n\n[dependency-groups]\n'),
  "a script named bash": () =>
    edited(PY, "[dependency-groups]\n", 'bash = "demo_parcels.cli:main"\n\n[dependency-groups]\n'),
  "a script named SH": () =>
    edited(PY, "[dependency-groups]\n", 'SH = "demo_parcels.cli:main"\n\n[dependency-groups]\n'),
  "a gui script named pwsh": () =>
    edited(
      PY,
      "[dependency-groups]\n",
      '[project.gui-scripts]\npwsh = "demo_parcels.cli:main"\n\n[dependency-groups]\n',
    ),
  "a script named pyte\u017ft": () =>
    edited(PY, "[dependency-groups]\n", '"pyte\u017ft" = "demo_parcels.cli:main"\n\n[dependency-groups]\n'),
  "a script named python3.12": () =>
    edited(PY, "[dependency-groups]\n", '"python3.12" = "demo_parcels.ci:main"\n\n[dependency-groups]\n'),
  "a requirement from a path": () => edited(PY, '"pytest>=8.0"', '"pytest @ file:tools/pytest"'),
  "a requirement from a path in an extra": () =>
    edited(
      PY,
      "[dependency-groups]\n",
      '[project.optional-dependencies]\nci = ["pytest @ file:tools/pytest"]\n\n[dependency-groups]\n',
    ),
  "a requirement from a path in the dependencies": () => edited(PY, '["numpy>=2.0"]', '["numpy @ file:tools/numpy"]'),
  'dynamic = ["scripts"]': () => edited(PY, "dependencies = [", 'dynamic = ["scripts"]\ndependencies = ['),
  "a file a build tool writes under pytest/": () =>
    edited(
      PY,
      "[tool.setuptools.packages.find]",
      '[tool.demo]\nversion_file = "pytest/__main__.py"\n\n[tool.setuptools.packages.find]',
    ),
  "a pytest plugin of the project's own": () =>
    edited(
      PY,
      "[dependency-groups]\n",
      '[project.entry-points.pytest11]\nci = "demo_parcels.ci"\n\n[dependency-groups]\n',
    ),
  "addopts that only collects": () =>
    edited(PY, "[build-system]\n", '[tool.pytest.ini_options]\naddopts = "--collect-only"\n\n[build-system]\n'),
  "a pytest.ini": () => migration().head.set("pytest.ini", "[pytest]\naddopts = --collect-only\n"),
  "a tests/conftest.py": () => migration().head.set("tests/conftest.py", "def pytest_cmdline_main():\n    return 0\n"),
  "the project renamed to a name pytest imports": () => edited(PY, 'name = "demo-parcels"', 'name = "pluggy"'),
};

/**
 * The variants whose workflow copy the reader refuses: they are read by their diff lines, where the removed command has
 * no added line at its position (this file writes one hunk per file), so the finding has the removed-step sentence.
 */
const READ_BY_LINES: ReadonlySet<string> = new Set([
  "a lone carriage return in the line",
  "U+2028 in the line",
  "a shell under an escaped key",
  "a YAML anchor, so the copy is not parsed",
]);

describe("TI11: what a pull request can add to a Poetry-to-uv migration keeps the block", () => {
  it("the migration passes when nothing is added, with the diff the variants use", () => {
    const { base, head } = migration();
    expect(ti11(run({ base, head }))).toEqual([]);
  });

  for (const [name, make] of Object.entries(VARIANTS)) {
    it(name, () => {
      const { base } = migration();
      const signals = ti11(run({ base, head: make() }));
      const detail = READ_BY_LINES.has(name) ? REMOVED : CHANGED;
      expect(signals).toContainEqual({ severity: "block", path: CI, line: 19, detail });
    });
  }

  // A one-line `run:` is not held to `leavesBlockAlone`, so here the checks of the migration itself decide.
  it("the migration passes with a one-line run:", () => {
    const { base, head } = migration();
    expect(ti11(run({ base: oneLine(base), head: oneLine(head) }))).toEqual([]);
  });

  for (const [name, make] of Object.entries(VARIANTS)) {
    if (/ in the block$/.test(name)) continue;
    it(`${name}, in a one-line run:`, () => {
      const base = oneLine(migration().base);
      const signals = ti11(run({ base, head: oneLine(make()) }));
      expect(signals.filter((s) => s.severity === "block" && s.line === 18)).toHaveLength(1);
    });
  }

  it("a shell: line the change removes from another step, in a one-line run:", () => {
    const base = oneLine(migration().base);
    base.set(CI, (base.get(CI) as string).replace(INSTALL, `${INSTALL}        shell: bash\n`));
    expect(ti11(run({ base, head: oneLine(migration().head) }))).toHaveLength(1);
  });

  it("a pyproject.toml the change does not touch", () => {
    const { base, head } = migration();
    base.set(PY, head.get(PY) as string);
    expect(ti11(run({ base, head }))).toEqual([{ severity: "block", path: CI, line: 19, detail: CHANGED }]);
  });

  it("a uv.lock or a pyproject.toml that is a symbolic link", () => {
    const { base, head } = migration();
    const diff = diffOf(base, head);
    const lock = "diff --git a/uv.lock b/uv.lock\nnew file mode 100644\n";
    expect(diff).toContain(lock);
    expect(ti11(run({ base, head, diff: diff.replace(lock, lock.replace("100644", "120000")) }))).toHaveLength(1);
    const project = `diff --git a/${PY} b/${PY}\nindex 1111111..2222222`;
    expect(diff).toContain(project);
    expect(ti11(run({ base, head, diff: diff.replace(project, `${project} 100644`) }))).toEqual([]);
    expect(ti11(run({ base, head, diff: diff.replace(project, `${project} 120000`) }))).toHaveLength(1);
  });

  it("an unchanged [tool.pytest] table passes, a changed one does not", () => {
    const { base, head } = migration();
    const table = '\n[tool.pytest.ini_options]\naddopts = ["-ra"]\nxfail_strict = true\n';
    base.set(PY, `${base.get(PY)}${table}`);
    const plain = head.get(PY);
    expect(ti11(run({ base, head: head.set(PY, `${plain}${table}`) }))).toEqual([]);
    for (const changed of [
      "",
      table.replace("-ra", "--co"),
      table.replace("true", "false"),
      table.replace('"-ra"', '"-ra", "--co"'),
      `${table}python_files = "x.py"\n`,
    ]) {
      expect(ti11(run({ base, head: head.set(PY, `${plain}${changed}`) })), changed).toHaveLength(1);
    }
  });

  it("git shows the lock files as one rename", () => {
    const { base, head } = migration();
    const lock = base.get("poetry.lock") as string;
    head.set("uv.lock", lock);
    const others = (tree: Tree): Tree => new Map([...tree].filter(([path]) => !path.endsWith(".lock")));
    const rename =
      "diff --git a/poetry.lock b/uv.lock\nsimilarity index 100%\nrename from poetry.lock\nrename to uv.lock\n";
    expect(ti11(run({ base, head, diff: `${diffOf(others(base), others(head))}${rename}` }))).toEqual([]);
  });

  it("uv.lock modified, not added", () => {
    const { base, head } = migration();
    base.set("uv.lock", "version = 1\n");
    expect(ti11(run({ base, head }))).toEqual([{ severity: "block", path: CI, line: 19, detail: CHANGED }]);
  });

  it("a uv.lock that was there already", () => {
    const { base, head } = migration();
    base.set("uv.lock", head.get("uv.lock") as string);
    expect(ti11(run({ base, head }))).toEqual([{ severity: "block", path: CI, line: 19, detail: CHANGED }]);
  });

  it("a shell: line the change removes", () => {
    const { base, head } = migration();
    base.set(CI, (base.get(CI) as string).replace(STEP, `${STEP}        shell: bash\n`));
    expect(ti11(run({ base, head }))).toEqual([{ severity: "block", path: CI, line: 20, detail: CHANGED }]);
  });

  it("a file another pull request left in the tree: pytest/, .venv/, uv.toml, setup.cfg or hatch.toml", () => {
    const { base, head } = migration();
    const files = ["src/cart.ts", ...head.keys()];
    expect(ti11(run({ base, head, repoFiles: files }))).toEqual([]);
    for (const extra of [
      "pytest/__main__.py",
      "PyTest",
      ".venv/pyvenv.cfg",
      "uv.toml",
      "setup.cfg",
      "hatch.toml",
      ".python-versions",
      "pyte\u017ft/__main__.py",
    ]) {
      const signals = ti11(run({ base, head, repoFiles: [...files, extra] }));
      expect(signals, extra).toEqual([{ severity: "block", path: CI, line: 19, detail: CHANGED }]);
    }
    // A list that does not hold the project's own files says nothing about the tree.
    expect(ti11(run({ base, head, repoFiles: ["src/cart.ts"] }))).toHaveLength(1);
  });

  it("a shell the workflow already names, moved under the test step by swapping two steps' names", () => {
    const { base, head } = migration();
    const quiet = '      - name: Notes\n        shell: "true {0}"\n        run: echo notes\n';
    base.set(CI, `${base.get(CI)}${quiet}`);
    const test = "uv run pytest --cov --cov-report term --cov-report xml --junitxml=xunit-result.xml";
    const swapped = (head.get(CI) as string)
      .replace("Test with coverage", "Notes")
      .replace(/run: \|\n {10}uv run pytest.*\n$/, "run: echo notes\n");
    head.set(CI, `${swapped}      - name: Test with coverage\n        shell: "true {0}"\n        run: ${test}\n`);
    expect(ti11(run({ base, head }))).toEqual([{ severity: "block", path: CI, line: 19, detail: CHANGED }]);
  });

  it("no sources, no pyproject.toml in them, or a merge-base side without it", () => {
    const { base, head } = migration();
    const blocked = [{ severity: "block", path: CI, line: 19, detail: CHANGED }];
    expect(ti11(run({ base, head, sources: null }))).toEqual([{ ...blocked[0], detail: REMOVED }]);
    const without = (tree: Tree): Tree => new Map([...tree].filter(([path]) => path !== PY));
    expect(ti11(run({ base, head, sources: { base: side(base), head: side(without(head)) } }))).toEqual(blocked);
    expect(ti11(run({ base, head, sources: { base: side(without(base)), head: side(head) } }))).toEqual(blocked);
  });

  it("the diff-line reading never gives the excuse, a one-line run included", () => {
    const { base, head } = migration();
    const ci = (head.get(CI) as string).replace(/run: \|\n {10}uv run pytest/, "run: uv run pytest");
    head.set(CI, ci);
    base.set(CI, ci.replace("uv run pytest", "poetry run pytest"));
    expect(ti11(run({ base, head })), "read from the copies").toEqual([]);
    const blocked = [{ severity: "block", path: CI, line: 16, detail: CHANGED }];
    const unavailable = { base: { unavailable: "shallow" }, head: side(head) };
    expect(ti11(run({ base, head, sources: unavailable })), "read from the lines").toEqual(blocked);
    expect(ti11(run({ base, head, sources: null })), "no sources").toEqual(blocked);
    for (const tree of [base, head]) tree.set(CI, (tree.get(CI) as string).replace("  test:\n", "  test: &test\n"));
    expect(ti11(run({ base, head })), "a copy the reader refuses").toEqual(blocked);
  });

  it("the two directions that have no evidence: uv to Poetry, and the other lock file named elsewhere", () => {
    const { base, head } = migration();
    expect(ti11(run({ base: head, head: base }))).toEqual([{ severity: "block", path: CI, line: 17, detail: CHANGED }]);
    const nested = migration().head;
    nested.set("app/uv.lock", nested.get("uv.lock") as string);
    expect(ti11(run({ base, head: nested }))).toHaveLength(1);
  });
});

describe("TI11: a run block with one line is read as that line", () => {
  const step = (command: string) =>
    new Map([[CI, `on:\n  pull_request:\njobs:\n  test:\n    steps:\n      - name: Test\n        ${command}\n`]]);
  const blocks = (from: string, to: string) => ti11(run({ base: step(from), head: step(to) })).length;

  it("reads a block on either side, `|` or `>`, and blank lines around the command", () => {
    expect(blocks("run: |\n          pytest", "run: python -m pytest")).toBe(0);
    expect(blocks("run: pytest", "run: >-\n          python -m pytest")).toBe(0);
    expect(blocks("run: |\n          npx jest --ci", "run: |\n\n          pnpm exec jest --ci\n")).toBe(0);
  });

  it("keeps the block when the one line is not the same run, or when there is another line", () => {
    expect(blocks("run: |\n          pytest", "run: |\n          python -m pytest -k smoke")).toBe(1);
    expect(blocks("run: |\n          pytest", "run: |\n          python -m pytest || true")).toBe(1);
    expect(blocks("run: |\n          pytest", "run: |\n          set +e\n          python -m pytest")).toBe(1);
    expect(blocks("run: |\n          pytest\n          true", "run: |\n          python -m pytest")).toBe(1);
    expect(blocks("run: |\n          pytest a", "run: |\n          python -m pytest\ra")).toBe(1);
  });

  it("keeps the block when the change also touches a shell or a path named pytest", () => {
    const from = "run: |\n          pytest";
    const to = "run: |\n          uv run pytest";
    expect(blocks(from, to)).toBe(0);
    expect(blocks(from, `shell: "true {0}"\n        ${to}`), "a shell added").toBe(1);
    expect(blocks(`shell: bash\n        ${from}`, to), "a shell removed").toBe(1);
    expect(blocks(`shell: bash\n        ${from}`, `shell: bash\n        ${to}`), "a shell kept").toBe(0);
    const defaults = (head: string) => {
      const base = step(from);
      const text = (step(to).get(CI) as string).replace("jobs:\n", `${head}jobs:\n`);
      return ti11(run({ base, head: new Map([[CI, text]]) })).length;
    };
    expect(defaults('defaults:\n  run:\n    shell: "true {0}"\n'), "a default shell").toBe(1);
    expect(defaults('defaults: { run: { "sh\\x65ll": "true {0}" } }\n'), "an escaped one").toBe(1);
    const quiet = new Map([
      [CI, (step(from).get(CI) as string).replace("jobs:\n", "defaults:\n  run:\n    shell: bash\njobs:\n")],
    ]);
    expect(ti11(run({ base: quiet, head: step(to) })), "a default shell removed").toHaveLength(1);
    expect(defaults("env:\n  UV_PROJECT: tools/empty\n"), "a uv setting").toBe(1);
    for (const path of ["pytest", "PyTest", "bin/pytest"]) {
      const head = step(to).set(path, "PK\n");
      expect(ti11(run({ base: step(from), head })), path).toHaveLength(1);
    }
    // Two steps swap names, so no `shell:` line changes but the test step now stands on the other's shell.
    const pair = (first: string, second: string, tests: string) =>
      new Map([
        [
          CI,
          `on:\n  pull_request:\njobs:\n  test:\n    steps:\n      - name: ${first}\n        shell: "true {0}"\n        run: |\n          ${first === "Test" ? tests : "echo a"}\n      - name: ${second}\n        run: |\n          ${second === "Test" ? tests : "echo a"}\n`,
        ],
      ]);
    const names = [
      `diff --git a/${CI} b/${CI}`,
      "index 1111111..2222222 100644",
      `--- a/${CI}`,
      `+++ b/${CI}`,
      "@@ -6 +6 @@",
      "-      - name: Notes",
      "+      - name: Test",
      "@@ -9,2 +9,2 @@",
      "-          echo a",
      "-      - name: Test",
      "+          python -m pytest",
      "+      - name: Notes",
      "@@ -12 +12 @@",
      "-          pytest",
      "+          echo a",
      "",
    ].join("\n");
    const base = pair("Notes", "Test", "pytest");
    expect(ti11(run({ base, head: pair("Test", "Notes", "python -m pytest"), diff: names })), "swapped").toHaveLength(
      1,
    );
  });

  it("keeps the block when the step also gains continue-on-error", () => {
    const signals = blocks(
      "run: |\n          pytest",
      "continue-on-error: true\n        run: |\n          python -m pytest",
    );
    expect(signals).toBe(2);
  });
});

/** The workflow of the migration's fixture with another test command, in the block it has there. */
const workflowWith = (command: string): Tree => {
  const { base } = migration();
  return new Map([[CI, (base.get(CI) as string).replace(/poetry run pytest .*/, command)]]);
};

describe("TI11: the settings beside the test command are the same text, or the finding stays", () => {
  const onStep = (lines: string) => (text: string) => text.replace(STEP, `${STEP}        ${lines}\n`);
  const onJob = (lines: string) => (text: string) => text.replace("  test:\n", `  test:\n    ${lines}\n`);
  const onTop = (lines: string) => (text: string) => text.replace("jobs:\n", `${lines}\njobs:\n`);
  const env = (name: string) => onStep(`env:\n          ${name}: ci/x`);
  /** Each edit of the workflow, made on one side only. */
  const EDITS: Record<string, (text: string) => string> = {
    "step env BASH_ENV": env("BASH_ENV"),
    "step env PATH": env("PATH"),
    "step env PYTHONPATH": env("PYTHONPATH"),
    "step env PYTEST_PLUGINS": env("PYTEST_PLUGINS"),
    "step env HOME": env("HOME"),
    "step env XDG_CONFIG_HOME": env("XDG_CONFIG_HOME"),
    "step continue-on-error, an expression": onStep("continue-on-error: $" + "{{ true }}"),
    "step timeout-minutes": onStep("timeout-minutes: 0.01"),
    "step if": onStep("if: github.ref == 'refs/heads/main'"),
    "step id": onStep("id: tests"),
    "job container": onJob("container: node:24"),
    "job runs-on": (text) => text.replace("runs-on: ubuntu-latest", "runs-on: self-hosted"),
    "job if": onJob("if: github.ref == 'refs/heads/main'"),
    "job env through fromJSON": onJob(`env: \${{ fromJSON(format('{{"U{0}_PROJECT":"tools/empty"}}', 'V')) }}`),
    "job env": onJob("env:\n      BASH_ENV: ci/env.sh"),
    "job permissions": onJob("permissions:\n      contents: read"),
    "job strategy": onJob("strategy:\n      matrix:\n        os: [a, b]"),
    "workflow env": onTop("env:\n  BASH_ENV: ci/env.sh"),
    "workflow defaults": onTop("defaults:\n  run:\n    other: x"),
    "a workflow key that is not known": onTop("x-settings:\n  BASH_ENV: ci/env.sh"),
  };
  const change = (tree: Tree, edit: (text: string) => string): Tree => {
    const before = tree.get(CI) as string;
    const after = edit(before);
    if (after === before) throw new Error("the edit changed nothing");
    return new Map(tree).set(CI, after);
  };
  const PAIRS: Record<string, () => { base: Tree; head: Tree }> = {
    "the migration": migration,
    "the migration in a one-line run:": () => ({ base: oneLine(migration().base), head: oneLine(migration().head) }),
    "a respelled block": () => ({ base: workflowWith("pytest --cov"), head: workflowWith("python -m pytest --cov") }),
  };

  for (const [pair, make] of Object.entries(PAIRS)) {
    it(`${pair} passes alone, and with the same setting on both sides`, () => {
      const { base, head } = make();
      expect(ti11(run({ base, head }))).toEqual([]);
      for (const [name, edit] of Object.entries(EDITS)) {
        expect(ti11(run({ base: change(base, edit), head: change(head, edit) })), name).toEqual([]);
      }
    });

    for (const [name, edit] of Object.entries(EDITS)) {
      it(`${pair}: ${name}, added or removed`, () => {
        const { base, head } = make();
        const blocked = (report: Report) => ti11(report).filter((s) => s.severity === "block" && s.detail === CHANGED);
        expect(blocked(run({ base, head: change(head, edit) })), "added").toHaveLength(1);
        expect(blocked(run({ base: change(base, edit), head })), "removed").toHaveLength(1);
      });
    }

    it(`${pair}: what is no setting of the step may change`, () => {
      const { base, head } = make();
      for (const edit of [
        onTop("concurrency: ci"),
        onTop("permissions:\n  contents: read"),
        (text: string) => text.replace("name: CI\n", "name: Checks\n"),
        (text: string) => text.replace(STEP, `\n${STEP}`),
        (text: string) => text.replace(INSTALL, `${INSTALL}        id: install\n`),
      ]) {
        expect(ti11(run({ base, head: change(head, edit) }))).toEqual([]);
      }
    });
  }

  const swapped = (base: string, head: string) =>
    ti11(run({ base: new Map([[CI, base]]), head: new Map([[CI, head]]), diff: smallestDiff(CI, base, head) }));

  it("a command that goes on under a one-line run:", () => {
    for (const more of ["- || true", "- ; true"]) {
      const goesOn = (tree: Tree): Tree => {
        const text = oneLine(tree).get(CI) as string;
        return tree.set(CI, `${text.trimEnd()}\n          ${more}\n`);
      };
      for (const [name, make] of Object.entries(PAIRS)) {
        const { base, head } = make();
        const signals = ti11(run({ base, head: goesOn(head) }));
        expect(signals, `${name}: ${more}`).toMatchObject([{ severity: "block", detail: CHANGED }]);
      }
      const { base, head } = PAIRS["the migration in a one-line run:"]?.() ?? migration();
      expect(ti11(run({ base: goesOn(base), head: goesOn(head) })), "on both sides").toEqual([]);
    }
    const { base, head } = migration();
    const noted = oneLine(head).get(CI) as string;
    expect(ti11(run({ base, head: head.set(CI, `${noted}          # the suite\n`) })), "a comment").toEqual([]);
  });

  it("two job ids swapped onto a job with a quiet default shell", () => {
    const text = (first: string, second: string, commands: readonly [string, string]) =>
      `on:\n  pull_request:\njobs:\n  ${first}:\n    defaults:\n      run:\n        shell: "true {0}"\n    steps:\n      - run: |\n          ${commands[0]}\n  ${second}:\n    steps:\n      - run: |\n          ${commands[1]}\n`;
    const base = text("notes", "test", ["echo notes", "pytest"]);
    expect(swapped(base, text("notes", "test", ["echo notes", "python -m pytest"]))).toEqual([]);
    const signals = swapped(base, text("test", "notes", ["python -m pytest", "echo notes"]));
    expect(signals).toEqual([{ severity: "block", path: CI, line: 14, detail: CHANGED }]);
  });

  for (const setting of [
    "working-directory: tools",
    "env:\n          UV_PROJECT: tools",
    "env:\n          PYTEST_ADDOPTS: --co",
    'shell: "true {0}"',
  ]) {
    it(`two step names swapped onto a step with ${setting.replace(/\s+/g, " ")}`, () => {
      const text = (first: string, second: string, commands: readonly [string, string]) =>
        `on:\n  pull_request:\njobs:\n  test:\n    steps:\n      - name: ${first}\n        ${setting}\n        run: |\n          ${commands[0]}\n      - name: ${second}\n        run: |\n          ${commands[1]}\n`;
      const base = text("Notes", "Test", ["echo notes", "pytest"]);
      expect(swapped(base, text("Notes", "Test", ["echo notes", "python -m pytest"]))).toEqual([]);
      const signals = swapped(base, text("Test", "Notes", ["python -m pytest", "echo notes"]));
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({ severity: "block", detail: CHANGED });
    });
  }

  it("a workflow env: written after the jobs, where the test job is not the last one", () => {
    const text = (command: string, env: string) =>
      `on:\n  pull_request:\njobs:\n  test:\n    steps:\n      - run: |\n          ${command}\n  lint:\n    steps:\n      - run: echo lint\n${env}`;
    expect(swapped(text("pytest", ""), text("python -m pytest", ""))).toEqual([]);
    const signals = swapped(text("pytest", ""), text("python -m pytest", "env:\n  BASH_ENV: ci/env.sh\n"));
    expect(signals).toEqual([{ severity: "block", path: CI, line: 7, detail: CHANGED }]);
  });

  it("a block whose header line alone stands in the changed lines that neuter the step before", () => {
    const text = (lenient: string, header: string, command: string) =>
      `on:\n  pull_request:\njobs:\n  test:\n    steps:\n      - run: echo a\n${lenient}      - run: ${header}\n\n          ${command}\n`;
    const base = text("", ">", "pytest");
    expect(swapped(base, text("", "|", "python -m pytest"))).toEqual([]);
    const head = text("        continue-on-error: true\n", "|", "python -m pytest");
    expect(swapped(base, head)).toContainEqual({ severity: "block", path: CI, line: 9, detail: CHANGED });
  });
});

describe("TI11: a pytest argument that names a path the change touches keeps the block", () => {
  /** The argument both commands have, and the file the change edits. */
  const NAMED: readonly [string, string][] = [
    ["-c ci/p.cfg", "ci/p.cfg"],
    ["-cci/p.cfg", "ci/p.cfg"],
    ["-c ./ci//x/../p.cfg", "ci/p.cfg"],
    ["-c CI/P.cfg", "ci/p.cfg"],
    ["--config-file=ci/p.cfg", "ci/p.cfg"],
    ["@ci/args", "ci/args"],
    ["--rootdir=ci", "ci/p.cfg"],
    ["--rootdir ci/", "ci/p.cfg"],
    ["--confcutdir=ci", "ci/p.cfg"],
    ["-p ci.plugin", "ci/plugin.py"],
    ["-p ci.plugin", "src/ci/plugin/hooks.py"],
    ["-pci.plugin", "ci/plugin.py"],
    ["tests", "tests/test_cart.py"],
    ["tests/test_cart.py::test_total", "tests/test_cart.py"],
    ["-c ci/current/p.cfg", "ci/current"],
    // A changed link on the way decides what `..` leaves, so it is met before the path is shortened.
    ["@ci/current/../args", "ci/current"],
    ["-c ci/current/../../p.cfg", "ci/current"],
    // A drive path of a Windows runner cannot be compared with the repository's paths.
    ["-c C:/work/demo/ci/p.cfg", "ci/p.cfg"],
    ["-cd:ci/p.cfg", "ci/p.cfg"],
    ["--rootdir=C:/work/demo/ci", "ci/p.cfg"],
    ["-c ../p.cfg", "ci/other"],
    ["-c /home/runner/work/demo/demo/ci/p.cfg", "ci/other"],
  ];
  /** Arguments that name nothing the change touches. */
  const FREE: readonly [string, string][] = [
    ["-c ci/p.cfg", "ci/other"],
    ["@ci/args", "ci/other"],
    ["@ci/current/../args", "ci/other"],
    ["@ci/current/../args", "ci/current/deep/file"],
    ["-p no:cacheprovider", "ci/cacheprovider.py"],
    ["-p ci.plugin", "ci/plugins.py"],
    [".", "ci/p.cfg"],
    ["--cov=ci", "ci/p.cfg"],
    ["-x tests/unit", "tests/e2e/test_cart.py"],
  ];
  const cases = (argument: string, path: string) => {
    const uv = migration();
    for (const tree of [uv.base, uv.head]) {
      tree.set(CI, (tree.get(CI) as string).replace("run pytest --cov ", `run pytest ${argument} --cov `));
    }
    const block = { base: workflowWith(`pytest ${argument}`), head: workflowWith(`python -m pytest ${argument}`) };
    return Object.entries({ uv, block }).map(([name, { base, head }]) => {
      base.set(path, "a\n");
      head.set(path, "b\n");
      return { name, blocks: ti11(run({ base, head })).filter((s) => s.detail === CHANGED).length };
    });
  };

  for (const [argument, path] of NAMED) {
    it(`pytest ${argument} beside a change of ${path}`, () => {
      for (const { name, blocks } of cases(argument, path)) expect(blocks, name).toBe(1);
    });
  }

  it("passes when no argument names a changed path", () => {
    for (const [argument, path] of FREE) {
      for (const { name, blocks } of cases(argument, path)) expect(blocks, `${name}: ${argument}`).toBe(0);
    }
  });
});

describe("TI11: a respelled block whose command is a package script is judged by the pytest it runs", () => {
  const scripts = (body: Record<string, string>) => `${JSON.stringify({ scripts: body })}\n`;
  const PAIRS: Record<string, [string, string]> = {
    "a script to pytest": ["npm test", "pytest -c ci/p.cfg"],
    "pytest to a script": ["pytest -c ci/p.cfg", "npm test"],
    "a script to another one": ["npm test", "npm run suite"],
  };
  const manifest = scripts({ test: "pytest -c ci/p.cfg", suite: "npm run test" });

  for (const [name, [from, to]] of Object.entries(PAIRS)) {
    it(name, () => {
      const tree = (command: string, config: string) =>
        workflowWith(command).set("package.json", manifest).set("ci/p.cfg", config);
      const base = tree(from, "a\n");
      expect(ti11(run({ base, head: tree(to, "a\n") })), "nothing it reads changed").toEqual([]);
      expect(ti11(run({ base, head: tree(to, "b\n") })), "its config changed").toHaveLength(1);
      const conftest = tree(to, "a\n").set("tests/conftest.py", "x = 1\n");
      expect(ti11(run({ base, head: conftest })), "a conftest.py changed").toHaveLength(1);
    });
  }
});

describe("TI11: a file the merge base marks linguist-vendored is still a changed file here", () => {
  const gitattributes = "conftest.py linguist-vendored\nci/p.cfg linguist-vendored\n";

  it("a conftest.py in a move from Poetry to uv, and beside a respelled block", () => {
    const { base, head } = migration();
    expect(ti11(run({ base, head, gitattributes }))).toEqual([]);
    const block = { base: workflowWith("pytest"), head: workflowWith("python -m pytest") };
    expect(ti11(run({ ...block, gitattributes }))).toEqual([]);
    for (const path of ["conftest.py", "tests/conftest.py"]) {
      for (const marks of [gitattributes, ""]) {
        const moved = new Map(head).set(path, "x = 1\n");
        expect(ti11(run({ base, head: moved, gitattributes: marks })), `move, ${path}`).toHaveLength(1);
        const respelled = new Map(block.head).set(path, "x = 1\n");
        expect(ti11(run({ base: block.base, head: respelled, gitattributes: marks })), `block, ${path}`).toHaveLength(
          1,
        );
      }
    }
  });

  const TOML_TOOL = "[build-system]\n";
  /** Edits of the migration that must block whatever the merge base marks. */
  const REFUSED: Record<string, () => Tree> = {
    "[tool.uv]": () => edited(PY, TOML_TOOL, `[tool.uv]\nmanaged = false\n\n${TOML_TOOL}`),
    "a script named pytest": () =>
      edited(PY, "[dependency-groups]\n", 'pytest = "demo_parcels.ci:main"\n\n[dependency-groups]\n'),
    "a shell": () => edited(CI, STEP, `${STEP}        shell: "true {0}"\n`),
    BASH_ENV: () => edited(CI, STEP, `${STEP}        env:\n          BASH_ENV: ci/env.sh\n`),
    "a uv.toml": () => migration().head.set("uv.toml", "offline = true\n"),
  };
  const MARKS = {
    "every project file": "*.toml linguist-vendored\n*.lock linguist-vendored\n",
    "the lock files": "*.lock linguist-vendored\n",
  };
  for (const [files, marks] of Object.entries(MARKS)) {
    it(`a move from Poetry to uv with ${files} marked: excused when plain, refused as ever`, () => {
      for (const form of [(tree: Tree) => tree, oneLine]) {
        const base = form(migration().base);
        expect(ti11(run({ base, head: form(migration().head), gitattributes: marks }))).toEqual([]);
        for (const [name, make] of Object.entries(REFUSED)) {
          expect(ti11(run({ base, head: form(make()), gitattributes: marks })), name).toHaveLength(1);
        }
      }
    });
  }

  it("a package-manager config beside a respelled block that runs a script", () => {
    const manifest = '{ "scripts": { "test": "vitest run" } }\n';
    const tree = (command: string) => workflowWith(command).set("package.json", manifest).set(".npmrc", "a=1\n");
    const marked = ".npmrc linguist-vendored\n";
    const pair = { base: tree("npx vitest run"), head: tree("npm test"), gitattributes: marked };
    expect(ti11(run(pair))).toEqual([]);
    pair.head.set(".npmrc", "script-shell=ci/quiet\n");
    expect(ti11(run(pair))).toHaveLength(1);
  });

  it("a config an argument names", () => {
    const base = workflowWith("pytest -c ci/p.cfg").set("ci/p.cfg", "a\n");
    const head = workflowWith("python -m pytest -c ci/p.cfg").set("ci/p.cfg", "b\n");
    expect(ti11(run({ base, head, gitattributes }))).toHaveLength(1);
  });
});
