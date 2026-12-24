import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSourceSide } from "../src/testSources.js";
import { FIXTURES } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// TI11's `continue-on-error: true` warning says that a failing step no longer fails the job. A job or a step that is new
// never failed one, so the key on it says nothing about the tests, unless the new job or step took work over: it runs a
// test command or an action of the repository, or a command or an action some workflow of the change lost
// (`ti11NewNodes.ts`). The two shapes of the passing fixtures were seen in merged pull requests of outside repositories.

const TI11 = `${FIXTURES}test-integrity/TI11`;
const CI = ".github/workflows/ci.yml";
const OTHER = ".github/workflows/other.yml";
const LENIENT = "continue-on-error: true was added in a workflow, so a failing step no longer fails the job.";

type Tree = Record<string, string>;

const side = (tree: Tree): TestSourceSide => ({
  files: Object.entries(tree)
    .map(([path, text]) => ({ path, text }))
    .sort((a, b) => (a.path < b.path ? -1 : 1)),
  dropped: [],
});

function run(diff: string, base: Tree, head: Tree, mode: "block" | "warn" = "block"): Report {
  const report = check({
    version: "0.1.0",
    coverage: { text: "SF:src/cart.ts\nDA:1,1\nend_of_record\n", format: "lcov" },
    diff: { text: diff },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: 80,
    repoFiles: ["src/cart.ts", ...Object.keys(head)].sort(),
    testIntegrityMode: { input: mode },
    testSources: { base: side(base), head: side(head) },
  });
  expectValidReport(report);
  return report;
}

const ti11 = (report: Report) =>
  report.testIntegrity.signals
    .filter((s) => String(s.id) === "TI11")
    .map((s) => ({ severity: s.severity, path: s.path, line: s.line, detail: s.detail }));

/** Each fixture: the head line of its one warning, or null when it must give none. */
const CASES: Record<string, number | null> = {
  "pass-continue-on-error-new-job": null,
  "pass-continue-on-error-new-step": null,
  "warn-continue-on-error-new-test-job": 13,
  "warn-continue-on-error-renamed-job": 7,
  "warn-continue-on-error-moved-command": 13,
  "warn-continue-on-error-local-action": 12,
};

describe("TI11: continue-on-error on a new job or step, the fixtures", () => {
  for (const mode of ["block", "warn"] as const) {
    for (const [name, line] of Object.entries(CASES)) {
      it(`${name} in mode ${mode}`, () => {
        const text = (name_: string) => readFileSync(`${TI11}/${name}/${name_}`, "utf8");
        const base = { [CI]: text(`base/${CI}.txt`) };
        const head = { [CI]: text(`head/${CI}.txt`) };
        const expected = line === null ? [] : [{ severity: "warn", path: CI, line, detail: LENIENT }];
        expect(ti11(run(text("change.diff"), base, head, mode))).toEqual(expected);
      });
    }
  }
});

/** The diff of whole-file replacements: every line of the old text removed, every line of the new one added. */
function replaced(base: Tree, head: Tree): string {
  const lines = (text: string | undefined) => (text === undefined ? [] : text.replace(/\n$/, "").split("\n"));
  return [...new Set([...Object.keys(base), ...Object.keys(head)])]
    .filter((path) => base[path] !== head[path])
    .sort()
    .map((path) => {
      const a = lines(base[path]);
      const b = lines(head[path]);
      return [
        `diff --git a/${path} b/${path}`,
        ...(a.length === 0 ? ["new file mode 100644"] : b.length === 0 ? ["deleted file mode 100644"] : []),
        "index 1111111..2222222",
        a.length === 0 ? "--- /dev/null" : `--- a/${path}`,
        b.length === 0 ? "+++ /dev/null" : `+++ b/${path}`,
        `@@ -${a.length === 0 ? 0 : 1},${a.length} +${b.length === 0 ? 0 : 1},${b.length} @@`,
        ...a.map((line) => `-${line}`),
        ...b.map((line) => `+${line}`),
        "",
      ].join("\n");
    })
    .join("");
}

const TOP = "on:\n  pull_request:\njobs:\n";
const job = (id: string, steps: readonly string[], keys: readonly string[] = []) =>
  [`  ${id}:`, ...keys.map((key) => `    ${key}`), "    steps:", ...steps.map((step) => `      - ${step}`), ""].join(
    "\n",
  );
const SOFT = "continue-on-error: true";
const softStep = (name: string, line: string) => `name: ${name}\n        ${SOFT}\n        ${line}`;

/** The diff of trees whose files differ in one run of lines each, with only those lines. */
function smallest(base: Tree, head: Tree): string {
  const split = (text: string) => text.replace(/\n$/, "").split("\n");
  return Object.keys(base)
    .filter((path) => base[path] !== head[path])
    .sort()
    .map((path) => {
      const [a, b] = [split(base[path] as string), split(head[path] as string)];
      let start = 0;
      while (a[start] === b[start]) start++;
      let end = 0;
      while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
      const removed = a.slice(start, a.length - end);
      const added = b.slice(start, b.length - end);
      const at = `@@ -${removed.length === 0 ? start : start + 1},${removed.length} +${start + 1},${added.length} @@`;
      const lines = [...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)];
      return [
        `diff --git a/${path} b/${path}`,
        "index 1..2 100644",
        `--- a/${path}`,
        `+++ b/${path}`,
        at,
        ...lines,
        "",
      ].join("\n");
    })
    .join("");
}

const lenient = (base: Tree, head: Tree) =>
  ti11(run(replaced(base, head), base, head)).filter((signal) => signal.detail === LENIENT).length;

describe("TI11: a new job or step keeps the warning when it took work over", () => {
  const checks = job("checks", ["run: make test", "uses: acme/scan@v1"]);
  const base = { [CI]: TOP + checks };

  it("passes beside unchanged jobs", () => {
    expect(lenient(base, { [CI]: TOP + checks + job("audit", ["run: npm audit"], [SOFT]) })).toBe(0);
    expect(lenient(base, { [CI]: `${TOP}${checks}      - ${softStep("Note", "run: ./note.sh")}\n` })).toBe(0);
  });

  it("the key on a step of a new job, on a job that calls a reusable workflow, and in a new file stay", () => {
    expect(lenient(base, { [CI]: TOP + checks + job("audit", [softStep("Audit", "run: npm audit")]) })).toBe(1);
    const call = `  audit:\n    ${SOFT}\n    uses: acme/flows/.github/workflows/audit.yml@v1\n`;
    expect(lenient(base, { [CI]: TOP + checks + call })).toBe(1);
    expect(lenient(base, { ...base, [OTHER]: TOP + job("audit", ["run: npm audit"], [SOFT]) })).toBe(1);
  });

  it("a job or a step that was there and gains the key", () => {
    expect(lenient(base, { [CI]: TOP + job("checks", ["run: make test", "uses: acme/scan@v1"], [SOFT]) })).toBe(1);
    const step = job("checks", [`run: make test\n        ${SOFT}`, "uses: acme/scan@v1"]);
    expect(lenient(base, { [CI]: TOP + step })).toBe(1);
  });

  it("a command of a job or a step of the same file that lost it", () => {
    const stub = job("checks", ["run: echo moved", "uses: acme/scan@v1"]);
    const moved = [
      ["run: make test"],
      ["run: make   test # the suite"],
      ['run: "make test"'],
      ["run: |\n          set -e\n          make test # the suite"],
      ["run: make deps && make test"],
    ];
    for (const steps of moved) {
      expect(lenient(base, { [CI]: TOP + stub + job("suite", steps, [SOFT]) }), steps[0]).toBe(1);
    }
    const inStep = `${TOP}${stub}      - ${softStep("Suite", "run: make test")}\n`;
    expect(lenient(base, { [CI]: inStep })).toBe(1);
  });

  it("a command that a folded block spells over two lines", () => {
    const folded = { [CI]: TOP + job("checks", ["run: >-\n          make\n          unit"]) };
    const stub = job("checks", ["run: echo moved"]);
    expect(lenient(folded, { [CI]: TOP + stub + job("suite", ["run: make unit"], [SOFT]) })).toBe(1);
  });

  it("a command on its own line of a quoted run:, and one of two runs of a command", () => {
    const quoted = { [CI]: TOP + job("checks", ['run: "echo ready\\nmake unit"']) };
    const ready = job("checks", ["run: echo ready"]);
    expect(lenient(quoted, { [CI]: TOP + ready + job("suite", ["run: make unit"], [SOFT]) }), "quoted").toBe(1);
    const lines = (...commands: string[]) => job("checks", [`run: |\n          ${commands.join("\n          ")}`]);
    const twice = { [CI]: TOP + lines("cd a", "make unit", "cd ../b", "make unit") };
    const suite = job("suite", ["run: make unit"], [SOFT]);
    expect(lenient(twice, { [CI]: TOP + lines("cd a", "make unit") + suite }), "twice").toBe(1);
    expect(lenient(twice, { [CI]: (twice[CI] as string) + suite }), "kept twice").toBe(0);
  });

  it("one of two runs, when the step keeps the other in a folded block", () => {
    const twice = { [CI]: TOP + job("checks", ["run: |\n          make unit\n          make unit"]) };
    const suite = job("suite", ["run: make unit"], [SOFT]);
    for (const kept of ["run: >-\n          make unit", "run: >-\n          make unit\n          make unit"]) {
      expect(lenient(twice, { [CI]: TOP + job("checks", [kept]) + suite }), kept).toBe(1);
    }
    // An unchanged folded block lost nothing.
    const folded = TOP + job("checks", ["run: >-\n          make\n          unit"]);
    expect(lenient({ [CI]: folded }, { [CI]: folded + suite }), "unchanged").toBe(0);
  });

  it("a command a workflow that cannot be parsed held in a folded block or over several lines", () => {
    const anchored = (run: string) => `${TOP}  unit: &unit\n    steps:\n      - ${run}\n`;
    const head = TOP + checks + job("suite", ["run: make unit"], [SOFT]);
    for (const script of [
      "run: >-\n          make\n          unit",
      "run: make\n          unit",
      "run: |\n          make \\\n          unit",
    ]) {
      const before = { ...base, [OTHER]: anchored(script) };
      expect(lenient(before, { [CI]: head, [OTHER]: anchored("run: echo moved") }), script).toBe(1);
      expect(lenient(before, { [CI]: head }), `${script}, deleted`).toBe(1);
      // Only the first or the second line of the command changes: the other one is not in the diff.
      const part = { [CI]: head, [OTHER]: anchored(script.replace("unit", "lint")) };
      const diff = smallest(before, part);
      expect(
        ti11(run(diff, before, part)).filter((s) => s.detail === LENIENT),
        `${script}, in part`,
      ).toHaveLength(1);
    }
    const other = { ...base, [OTHER]: anchored("run: echo a\n        id: a") };
    const renamed = { [CI]: head, [OTHER]: anchored("run: echo a\n        id: b") };
    expect(ti11(run(smallest(other, renamed), other, renamed)), "a line that is no command").toEqual([]);
  });

  it("an action of the same file that lost it, at another version too", () => {
    const stub = job("checks", ["run: make test", "run: echo moved"]);
    for (const uses of ["acme/scan@v1", "acme/scan@v2", "Acme/Scan@v2", '"acme/scan@v1"']) {
      expect(lenient(base, { [CI]: TOP + stub + job("scan", [`uses: ${uses}`], [SOFT]) }), uses).toBe(1);
    }
  });

  it("a job of the base file has no counterpart", () => {
    const two = { [CI]: TOP + checks + job("lint", ["run: make lint"]) };
    expect(lenient(two, { [CI]: TOP + checks + job("audit", ["run: npm audit"], [SOFT]) })).toBe(1);
  });

  it("a command another workflow of the change lost", () => {
    const soft = { [CI]: TOP + checks + job("suite", ["run: make unit"], [SOFT]) };
    const before = { ...base, [OTHER]: TOP + job("unit", ["run: make unit"]) };
    expect(lenient(before, { ...soft, [OTHER]: TOP + job("unit", ["run: echo moved"]) }), "changed").toBe(1);
    expect(lenient(before, soft), "deleted").toBe(1);
    expect(lenient(before, { ...soft, ...{ [OTHER]: before[OTHER] } }), "unchanged").toBe(0);
    // A copy the reader refuses (an anchor): the lines the diff removes stand for what it lost.
    const anchored = (text: string) => text.replace("  unit:\n", "  unit: &unit\n");
    const unread = { ...base, [OTHER]: anchored(before[OTHER]) };
    const head = { ...soft, [OTHER]: anchored(TOP + job("unit", ["run: echo moved"])) };
    expect(lenient(unread, head), "not parsed").toBe(1);
    const scan = (steps: readonly string[]) => anchored(TOP + job("unit", steps));
    const scanned = { [CI]: TOP + checks + job("scan", ["uses: acme/audit@v2"], [SOFT]) };
    const lostScan = lenient(
      { ...base, [OTHER]: scan(["uses: acme/audit@v1"]) },
      { ...scanned, [OTHER]: scan(["run: echo moved"]) },
    );
    expect(lostScan, "an action, not parsed").toBe(1);
    const long = (word: string) => scan([`run: echo ${word.repeat(300)}`]);
    const cut = lenient({ ...base, [OTHER]: long("ab") }, { ...scanned, [OTHER]: long("cd") });
    expect(cut, "not parsed and cut").toBe(1);
  });

  it("a workflow of the change that git shows as binary: what it lost is not known", () => {
    const head = { [CI]: TOP + checks + job("audit", ["run: npm audit"], [SOFT]) };
    const binary = `diff --git a/${OTHER} b/${OTHER}\nindex 1111111..2222222 100644\nBinary files a/${OTHER} and b/${OTHER} differ\n`;
    const signals = ti11(run(`${replaced(base, head)}${binary}`, base, head));
    expect(signals.filter((signal) => signal.detail === LENIENT)).toHaveLength(1);
  });

  it("a workflow renamed out of the folder whose merge-base copy is not read", () => {
    const head = { [CI]: TOP + checks + job("audit", ["run: npm audit"], [SOFT]) };
    const rename = `diff --git a/${OTHER} b/old.yml\nsimilarity index 100%\nrename from ${OTHER}\nrename to old.yml\n`;
    const signals = ti11(run(`${replaced(base, head)}${rename}`, base, head));
    expect(signals.filter((signal) => signal.detail === LENIENT)).toHaveLength(1);
  });

  it("a new job that holds the Pharn Guard action", () => {
    const guard = job("guard", ["uses: pharn-dev/pharn-guard@v0.18.0"], [SOFT]);
    expect(lenient(base, { [CI]: TOP + checks + guard })).toBe(1);
  });
});
