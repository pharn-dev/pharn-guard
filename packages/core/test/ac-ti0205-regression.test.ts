import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Report } from "../src/report.js";
import type { TestSources } from "../src/testSources.js";
import { withCore95Ti14Before } from "./core95-ti14.js";
import { exerciseMessages, withoutExerciseCheck } from "./exercise-repin.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";
import { withoutFix } from "./without-fix.js";

// check(), the config parser, the diff parser and the core helpers are loaded inside the test body: the AC test is
// written before check() compares test files, so nothing that depends on that may run while the file loads.
//
// What stays: every golden report, with and without sources; and every earlier signal fixture without sources gives
// the signals and messages it gave at the base commit (a digest taken there). What changes on purpose: with sources
// unavailable, an earlier fixture whose diff modifies a JS/TS or Python test file gains exactly one
// TEST_INTEGRITY_INDEX_UNAVAILABLE message and nothing else in its signals or messages; one that modifies none is
// unchanged.

const REPO_ROOT = "/home/runner/work/demo/demo";
const EARLIER_DIRS = ["TI01", "TI03", "TI04", "TI10", "TI11", "TI13", "TI14"];
/** Fixtures the 2026-11-01 review fixes add (TI10 no-op script, TI14 comment rule); left out of the digest. */
const REVIEW_1101_ADDED: ReadonlySet<string> = new Set([
  "TI10/block-colon-only.diff",
  "TI10/block-true-only.diff",
  "TI10/block-true-or-run.diff",
  "TI10/pass-true-then-run.diff",
  "TI14/block-threshold-emptied.diff",
  "TI14/block-threshold-lowered-nbsp-comment.diff",
  "TI14/block-threshold-padded-past-cap.diff",
]);
/**
 * The TI11 fixtures the signal-precision increment adds; the digest below is the base commit's, taken before they
 * existed, so they are left out of the loops over EARLIER_DIRS (and the old fixtures still hash to it).
 */
const NEW_TI11 = new Set([
  "pass-package-manager-swap.diff",
  "block-job-moved-with-tests.diff",
  "block-swap-drops-test.diff",
  "block-job-removed-script-kept.diff",
]);
/**
 * CORE-71 (R2.8): the TI11 flag fixtures and the TI13 new-file fixtures it adds, asserted by ac-core71-ti11-flags and
 * ac-core71-ti13-new-file; left out of the loops over EARLIER_DIRS, so the old fixtures still hash to the digest.
 */
const CORE71_ADDED: ReadonlySet<string> = new Set([
  "TI11/pass-pytest-cov-flags.diff",
  "TI11/pass-vitest-coverage.diff",
  "TI11/pass-jest-ci-coverage.diff",
  "TI11/pass-cov-report-value.diff",
  "TI11/block-pytest-path-added.diff",
  "TI11/block-pytest-k-added.diff",
  "TI11/block-pytest-cov-or-true.diff",
  "TI11/block-pass-with-no-tests-added.diff",
  "TI11/block-exclude-added.diff",
  "TI11/block-jest-version-flag.diff",
  "TI11/block-cov-separate-value.diff",
  "TI11/block-coverage-exclude-added.diff",
  "TI11/block-coverage-path-ignore-added.diff",
  "TI11/block-cov-config-added.diff",
  "TI11/block-coverage-false.diff",
  "TI13/warn-pragma-new-file.diff",
  "TI13/warn-istanbul-next-new-file.diff",
  "TI13/block-c8-file-new-file.diff",
  "TI13/block-v8-start-new-file.diff",
]);
/**
 * CORE-621: the TI10 positional-argument and TI11 added-step fixtures, asserted by the ac-ti10pos-* and ac-ti11pos-*
 * tests; left out of the loops over EARLIER_DIRS, so the old fixtures still hash to the digest.
 */
const CORE621_ADDED: ReadonlySet<string> = new Set([
  "TI10/block-positional-filter.diff",
  "TI10/block-positional-filter-jest.diff",
  "TI10/pass-whole-root-dir.diff",
  "TI10/pass-split-dirs.diff",
  "TI10/pass-coverage-flag.diff",
  "TI10/pass-reporter-value.diff",
  "TI10/pass-config-flag.diff",
  "TI10/pass-run-subcommand.diff",
  "TI10/pass-cov-value.diff",
  "TI10/pass-new-script-key.diff",
  "TI10/pass-kept-full-run.diff",
  "TI10/pass-mocha-glob.diff",
  "TI10/pass-node-test-glob.diff",
  "TI10/pass-quoted-name-filter.diff",
  "TI10/pass-bare-basename.diff",
  "TI11/warn-added-positional.diff",
  "TI11/block-modified-positional.diff",
  "TI11/pass-added-full-run.diff",
  "TI11/pass-added-with-full-run.diff",
  // CORE-400 follow-up 5: the moved-step fixtures, asserted by ac-ti11-moved-reusable-composite.
  "TI11/pass-moved-to-reusable-workflow.diff",
  "TI11/block-moved-to-composite-action.diff",
  // CORE-400 follow-up 5b: a step moved into a reusable workflow that no job calls, and one called from another file.
  "TI11/block-moved-to-uncalled-reusable.diff",
  "TI11/pass-moved-to-reusable-called-elsewhere.diff",
  // N1.11 (CORE-400): the coverage-flag fixtures, asserted by the ac-cfn4-* tests.
  "TI10/block-coverage-include-added.diff",
  "TI10/block-collect-coverage-from-added.diff",
  "TI10/pass-coverage-include-widened.diff",
  "TI10/pass-coverage-flags-kept.diff",
  "TI10/pass-coverage-first-adoption.diff",
  "TI11/block-cov-source-narrowed.diff",
  "TI11/block-coverage-include-narrowed.diff",
  "TI11/pass-coverage-include-widened.diff",
  "TI11/pass-coverage-flags-reordered.diff",
  // CORE-1346: the TI13 node:coverage fixtures, asserted by ti13-node-coverage.test.ts.
  "TI13/block-node-coverage-disable.diff",
  "TI13/block-node-coverage-disable-new-file.diff",
  "TI13/block-node-coverage-ignore-next.diff",
  "TI13/block-node-coverage-ignore-next-count-new-file.diff",
  "TI13/warn-node-coverage-ignore-next-new-file.diff",
  "TI13/pass-node-coverage-enable.diff",
]);
const JS_TS_PY = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py)$/;
const UNAVAILABLE = "TEST_INTEGRITY_INDEX_UNAVAILABLE";
/**
 * sha256 of the JSON list of { fixture, signals, messages } over the earlier fixtures without sources, in directory
 * then file order, as check() gave them at the base commit ad8277c.
 */
// Re-pinned by the name-only-moves change: only the two TI01 migration records changed (info to block, new detail),
// because TI01's same-stem rule now needs body evidence, not a name alone.
const BEFORE_DIGEST = "0197e0cfe0e50e9dfc8c453e5bfa978147632c47ab09dfc073d770cd965bb04f";
// ti03-skip-evasion (review B1) rewords the one TI03 sentence for a skip the diff shows as new. The records put the
// earlier sentence back before they are hashed, so BEFORE_DIGEST still pins every other byte of the outputs.
const TI03_ADDS_NOW =
  "A skip was added to a test that no removed line of this file opens, so the diff shows it as new.";
const TI03_ADDS_BEFORE = "A skip was added to a test that this change adds, so no test that ran before stops running.";
const asBefore = (json: string) => json.split(TI03_ADDS_NOW).join(TI03_ADDS_BEFORE);

const asFile = (report: unknown) => `${JSON.stringify(report, null, 2)}\n`;
const lines = (path: string) => fixture(path).trim().split("\n");

/** The exclusion patterns the TI14 fixture that appends an item is judged against: the items it appends. */
function excludeFor(name: string, text: string): string[] {
  if (name !== "TI14/block-exclude-appended.diff") return [];
  return text
    .split("\n")
    .filter((line) => /^\+\s+- /.test(line))
    .map((line) => line.replace(/^\+\s+- /, "").replace(/^["']|["']$/g, ""));
}

describe("TI02 and TI05 change the earlier outputs only where they mean to", () => {
  it("AC-21: the goldens stay byte-identical with and without sources, the earlier fixtures give their base-commit signals and messages without sources, and unavailable sources add exactly one INDEX_UNAVAILABLE message where a test file is modified", async () => {
    const { check } = await import("./text-coverage.js");
    const { parseConfig } = await import("../src/config.js");
    const { parseUnifiedDiff } = await import("../src/diff/unified.js");
    const { isTestFile } = await import("../src/testFiles.js");
    const core = await import("../src/index.js");
    const unavailable = core.unavailableTestSources("git cat-file failed");

    // The goldens, built as the test that owns each report.json builds them.
    const exclusionsConfig = parseConfig(fixture("golden-exclusions/ci.yml")) as {
      coverage?: { exclude?: string[]; threshold?: number };
    };
    const golden = (dir: string) => ({
      version: "0.1.0",
      diff: { text: fixture(`${dir}/pr.diff`) },
      repoRoot: REPO_ROOT,
      threshold: 80,
      repoFiles: lines(`${dir}/files.txt`),
    });
    const sets: Array<[string, TextCheckInput]> = [
      ["golden", { ...golden("golden"), coverage: { text: fixture("golden/coverage.info"), format: "lcov" as const } }],
      [
        "golden-cobertura",
        { ...golden("golden-cobertura"), coverage: { text: fixture("golden-cobertura/coverage.xml"), format: "auto" } },
      ],
      [
        "golden-exclusions",
        {
          ...golden("golden-exclusions"),
          coverage: { text: fixture("golden-exclusions/coverage.info"), format: "lcov" as const },
          threshold: exclusionsConfig.coverage?.threshold ?? null,
          exclude: exclusionsConfig.coverage?.exclude ?? [],
        },
      ],
      [
        "golden-multi",
        {
          ...golden("golden-multi"),
          coverage: {
            files: [
              { text: fixture("golden-multi/coverage-a.info"), file: "coverage/a/lcov.info" },
              { text: fixture("golden-multi/coverage-b.info"), file: "coverage/b/lcov.info" },
            ],
            format: "auto",
          },
        },
      ],
    ];
    const withText: TestSources = {
      base: { files: [{ path: "a.test.ts", text: 'it("a", () => { expect(1).toBe(1); });\n' }], dropped: [] },
      head: { files: [], dropped: [{ path: "c.test.ts", reason: "binary" }] },
    };
    for (const [dir, input] of sets) {
      const committed = fixture(`${dir}/report.json`);
      for (const [label, extra] of [
        ["without sources", {}],
        ["with sources", { testSources: withText }],
        ["with unavailable sources", { testSources: unavailable }],
      ] as const) {
        const report = check({ ...input, ...extra });
        expectValidReport(report);
        // Re-pinned for A8 step 1 (exercise-repin.ts): with readable sources the tests-exercise check may add its one
        // warn message and testIntegrity.exercise; with those taken out the report is the golden byte for byte.
        if (label !== "with sources") expect(exerciseMessages(report), `${dir} ${label}`).toEqual([]);
        expect(asFile(withoutExerciseCheck(report)), `${dir} ${label}: the committed report.json`).toBe(committed);
      }
    }

    // The earlier signal fixtures, first without sources: what they gave at the base commit.
    const records: Array<{ fixture: string; signals: unknown[]; messages: unknown[] }> = [];
    const runs: Array<{ name: string; text: string; input: TextCheckInput; without: Report }> = [];
    for (const dir of EARLIER_DIRS) {
      const names = readdirSync(`${FIXTURES}test-integrity/${dir}`)
        .filter(
          (name) =>
            name.endsWith(".diff") &&
            !(dir === "TI11" && NEW_TI11.has(name)) &&
            !REVIEW_1101_ADDED.has(`${dir}/${name}`) &&
            !CORE71_ADDED.has(`${dir}/${name}`) &&
            !CORE621_ADDED.has(`${dir}/${name}`),
        )
        .sort();
      for (const file of names) {
        const name = `${dir}/${file}`;
        const text = fixture(`test-integrity/${name}`);
        const files = `test-integrity/${name.replace(/\.diff$/, ".files.txt")}`;
        const input = {
          version: "0.1.0",
          coverage: { text: fixture("test-files-deleted/coverage.info"), format: "lcov" as const },
          diff: { text },
          repoRoot: REPO_ROOT,
          threshold: 80,
          repoFiles: lines(existsSync(`${FIXTURES}${files}`) ? files : "test-files-deleted/files.txt"),
          exclude: excludeFor(name, text),
          testIntegrityMode: { input: "block" as const },
        };
        const without = check(input);
        expectValidReport(without);
        if (name === "TI01/pass-binary.diff") {
          // CORE-50 (binary-diff-not-blind): this fixture (a deleted binary tests/img.test.ts) now gives one TI01 block,
          // where the base commit gave nothing. Assert that new record, then take it out, so BEFORE_DIGEST still pins
          // the base record of this fixture and every other one.
          const ti01 = (without.testIntegrity.signals as Array<{ id: string; path: string; severity: string }>).filter(
            (s) => s.id === "TI01",
          );
          expect(ti01.map((s) => [s.path, s.severity])).toEqual([["tests/img.test.ts", "block"]]);
          expect(without.messages.filter((m) => m.code === "TEST_INTEGRITY_TI01")).toHaveLength(1);
          records.push({
            fixture: name,
            signals: (without.testIntegrity.signals as Array<{ id: string }>).filter((s) => s.id !== "TI01"),
            messages: without.messages.filter((m) => m.code !== "TEST_INTEGRITY_TI01"),
          });
        } else {
          records.push({ fixture: name, signals: without.testIntegrity.signals, messages: without.messages });
        }
        runs.push({ name, text, input, without });
      }
    }
    expect(records.length).toBeGreaterThan(100);
    // fix-hints (H6): the signals and messages now carry a `fix`; it is taken out, so the digest still pins the base outputs.
    expect(
      createHash("sha256")
        // Re-pinned for CORE-95: the reworded TI14 sentence is put back first (core95-ti14.ts).
        .update(withCore95Ti14Before(asBefore(JSON.stringify(withoutFix(records)))))
        .digest("hex"),
      "the earlier fixtures without sources give what they gave at the base commit",
    ).toBe(BEFORE_DIGEST);

    // Then with sources unavailable: one INDEX_UNAVAILABLE message where the diff modifies a JS/TS or Python test
    // file, and nothing else changes in the signals or the other messages.
    let modifying = 0;
    for (const { name, text, input, without } of runs) {
      const withUnavailable = check({ ...input, testSources: unavailable });
      expectValidReport(withUnavailable);
      expect(withUnavailable.testIntegrity.signals, `${name}: the same signals`).toEqual(without.testIntegrity.signals);
      const compared = parseUnifiedDiff(text).some(
        (f) =>
          JS_TS_PY.test(f.path) &&
          isTestFile(f.path) &&
          (f.status === "modified" || (f.status === "renamed" && isTestFile(f.oldPath))),
      );
      const added = withUnavailable.messages.filter((m) => String(m.code) === UNAVAILABLE);
      expect(
        withUnavailable.messages.filter((m) => String(m.code) !== UNAVAILABLE),
        `${name}: the same other messages`,
      ).toEqual(without.messages);
      if (compared) {
        modifying++;
        expect(added, `${name}: one ${UNAVAILABLE} message`).toHaveLength(1);
        // block-fails-closed-unavailable (review HIGH 4): these runs are in block mode, where a whole-run
        // unavailable message is an error (it was a warn).
        expect(added[0]?.level).toBe("error");
      } else {
        expect(added, `${name}: no ${UNAVAILABLE} message`).toEqual([]);
      }
    }
    expect(modifying, "some earlier fixtures modify a test file").toBeGreaterThan(0);
  });
});
