import type { DiffFile } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { evaluateCoverageRules } from "../testConfig/coverageRules.js";
import { coverageConfigShadowed } from "../testConfig/coverageShadow.js";
import {
  hasCoverageSettings,
  isDedicatedTestConfig,
  type TestConfigKind,
  testConfigKind,
} from "../testConfig/kinds.js";
import { type ReadOutcome, readTestConfig } from "../testConfig/read.js";
import { type CoverageSettings, readCoverageConfig } from "../testConfig/readCoverage.js";
import {
  isRootCoverageFile,
  rootCoverageFilesBySide,
  rootCoverageNotRunTrigger,
  touchesRootCoverage,
} from "../testConfig/rootCoverage.js";
import { evaluateRules, type RuleFinding } from "../testConfig/rules.js";
import type { TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { compareRootCoverage } from "./ti09Effective.js";
import { hiddenAtHead, lookupOf, lostAtHead, sideText, signalOf, type UnreadConfigFile } from "./ti09Shared.js";

export type { UnreadConfigFile } from "./ti09Shared.js";

/** What TI09 found: the signals, the config files it could not read, and why it did not run at all. */
export interface TI09Result {
  signals: TestIntegritySignal[];
  unavailable: UnreadConfigFile[];
  notRun: string | null;
  /**
   * The root coverage.py files whose text the effective comparison passed to a reader, refused or not
   * (`compareRootCoverage`), sorted; empty when it
   * did not run. A vendored one is read here although its change is exempt, so `TEST_INTEGRITY_VENDORED_SKIPPED`
   * leaves it out (its text says no signal read the files it names).
   */
  rootRead: string[];
}

/** A diff entry whose config TI09 compares. */
interface Candidate {
  kind: TestConfigKind;
  path: string;
  oldPath: string;
  added: boolean;
}

/**
 * The modified, added and renamed entries whose path is a config kind TI09 reads. A deleted entry is never read. An
 * entry that git shows as binary is judged like any other (CORE-50): TI09 reads the base and head text of the config
 * from the test sources, never the diff's lines, so a binary diff changes nothing; a config it cannot read keeps its
 * existing handling (listed as unavailable, the `(config)` finding, or did-not-run).
 */
function candidatesOf(diff: readonly DiffFile[]): Candidate[] {
  const found: Candidate[] = [];
  for (const file of diff) {
    const kind = testConfigKind(file.path);
    if (kind === null) continue;
    if (file.status === "modified" || file.status === "added") {
      found.push({ kind, path: file.path, oldPath: file.oldPath, added: file.status === "added" });
    } else if (file.status === "renamed" && testConfigKind(file.oldPath) === kind) {
      found.push({ kind, path: file.path, oldPath: file.oldPath, added: false });
    }
  }
  return found;
}

/** One side of the per-file coverage pass: its coverage.py settings, or the reason the text could not be read. */
type CoverageSide = { settings: CoverageSettings } | { refused: string };

/**
 * TI09, a test-runner config or the coverage scope loosened. Per touched config file, a test-runner pass over the
 * base and head text, and a coverage pass that is per file for nested files and effective for the five root files.
 *
 * The test-runner pass reads the config files (vitest, vite, jest, playwright, mocha, `package.json`, pytest settings)
 * and compares the keys of a fixed table; see `evaluateRules`. That table includes the coverage scope of the JS runners
 * (vitest `test.coverage.include`, jest `collectCoverageFrom`). The path is the head path, the line the head line of
 * the key (null for JSON and for a key gone at head), and severity the mode, or `warn` for a raised retry count or
 * timeout and for a value that cannot be compared. A config new at head (a new file, a section or key new at head, or
 * a config not found at base) is judged on a few keys only: a narrowing key (`include`, `exclude`, `testMatch`,
 * `roots`, `testpaths` and the like) that it sets is a `warn`.
 *
 * The coverage pass judges a widened `[run] omit`, a narrowed `[run] source` and a lowered or removed `[report]
 * fail_under` (see `evaluateCoverageRules`). For the five root coverage.py files (`.coveragerc`, `.coveragerc.toml`,
 * `setup.cfg`, `tox.ini`, `pyproject.toml`) it is the effective comparison (`compareRootCoverage`): whenever the
 * change touches one of them, the settings of the file coverage.py reads at base are compared with those of the file it
 * reads at head, in coverage.py's order, a shared file being used only when it sets something coverage.py reads, and a
 * side with no used file being coverage.py's defaults. A root file that cannot be read fails closed at head and gives
 * one `warn` at base. Which root files exist on each side comes from the whole parsed diff and `repoFiles`
 * (`rootCoverageFilesBySide`), so a vendored root file still counts for which file coverage.py reads, and a touched root
 * file counts even when the list leaves it out; an untouched root file the list does not show is not consulted. A nested `setup.cfg`, `tox.ini`, `pyproject.toml` or `.coveragerc` is compared
 * file by file, as before, and a file new at head is not judged.
 *
 * A config that cannot be read is listed in `unavailable` (the first reason per path); it gives no signal, except that
 * a modified or renamed config whose settings were read at base and that is not found or not read at head gives one
 * `(config)` signal at the mode's severity (at most one per path, from either pass), so that an opaque wrapper or a
 * padded head cannot turn a block into a warn. A head refused as `too-large` or `too-deep` gives one too when the base
 * was readable and had no settings, or the file is new (`hiddenAtHead`). A head the test sources dropped (any drop reason, `binary` included) is
 * a head that could not be read. When a side of the sources is unavailable, nothing is read and `notRun` says why if a
 * dedicated config (`.coveragerc` included) is touched, if a root coverage.py file leaves the root (deleted, or renamed
 * away), or if a `.coveragerc.toml` arrives (`rootCoverageNotRunTrigger`). A modified or added root `setup.cfg`,
 * `tox.ini` or `pyproject.toml`, and a nested shared file, give nothing then. A `package.json`, `pyproject.toml`,
 * `setup.cfg` or `tox.ini` in neither list of a side is skipped without a word by the test-runner pass, while a root
 * coverage.py file the tracked files list on a side but the side's sources lack is unread and named `missing`.
 *
 * Beside both passes, an added `.coveragerc` or `.coveragerc.toml` that sits next to a tracked `setup.cfg`, `tox.ini`
 * or `pyproject.toml` gives one `warn` (see `coverageConfigShadowed`); it reads the diff and `repoFiles` only, so it is
 * returned on every path, the `notRun` one too. A shadow at the root is consumed by the effective comparison (it is
 * either its base-side `warn` or dropped, since the comparison itself reads which file wins); a nested one is returned
 * unchanged. `existenceDiff` is the whole parsed diff, read only for which root files exist on each side; it defaults
 * to `diff`.
 */
export function detectTI09(
  diff: readonly DiffFile[],
  sources: TestSources,
  mode: "block" | "warn",
  repoFiles: readonly string[],
  existenceDiff: readonly DiffFile[] = diff,
): TI09Result {
  const shadow = coverageConfigShadowed(diff, repoFiles).map((found) => ({
    found,
    signal: signalOf(found.path, found),
  }));
  // The root shadows go to the effective comparison, which returns one as its base-side warn or drops it; the nested
  // ones are returned unchanged.
  const rootShadow = shadow.filter(({ found }) => isRootCoverageFile(found.path)).map(({ found }) => found);
  const nestedShadow = shadow.filter(({ found }) => !isRootCoverageFile(found.path)).map(({ signal }) => signal);
  const allShadow = shadow.map(({ signal }) => signal);

  const candidates = candidatesOf(diff);
  const sides = touchesRootCoverage(diff) ? rootCoverageFilesBySide(existenceDiff, repoFiles) : null;
  if (candidates.length === 0 && sides === null)
    return { signals: allShadow, unavailable: [], notRun: null, rootRead: [] };

  const why = [
    ...new Set([sources.base, sources.head].flatMap((side) => ("unavailable" in side ? [side.unavailable] : []))),
  ];
  if (why.length > 0) {
    return candidates.some((candidate) => isDedicatedTestConfig(candidate.kind)) || rootCoverageNotRunTrigger(diff)
      ? { signals: allShadow, unavailable: [], notRun: why.join("; "), rootRead: [] }
      : { signals: allShadow, unavailable: [], notRun: null, rootRead: [] };
  }

  const baseSide = lookupOf(sources.base);
  const headSide = lookupOf(sources.head);
  const signals: TestIntegritySignal[] = [];
  const unavailable = new Map<string, string>();

  const sorted = [...candidates].sort((a, b) => byCodeUnit(a.path, b.path) || byCodeUnit(a.oldPath, b.oldPath));
  for (const candidate of sorted) {
    const baseText = candidate.added ? null : sideText(baseSide, candidate.oldPath);
    const headText = sideText(headSide, candidate.path);
    // A shared file in neither list of a side is skipped by both passes.
    const missing = (text: { text: string } | { reason: string } | null) =>
      text !== null && "reason" in text && text.reason === "missing";
    if (!isDedicatedTestConfig(candidate.kind) && (missing(baseText) || missing(headText))) continue;

    const readRunner = (text: { text: string } | { reason: string }, path: string): ReadOutcome =>
      "reason" in text ? { refused: text.reason } : readTestConfig(candidate.kind, path, text.text);
    const base = baseText === null ? null : readRunner(baseText, candidate.oldPath);
    const head = readRunner(headText, candidate.path);
    const baseContainer = base !== null && "container" in base ? base.container : null;
    const refusal = base !== null && "refused" in base ? base : "refused" in head ? head : null;
    if (refusal !== null && !unavailable.has(candidate.path)) unavailable.set(candidate.path, refusal.refused);

    let findings: RuleFinding[] = [];
    if (refusal !== null) {
      // A head the reader refuses (padded past a cap, nested too deep, broken) after a base it read: at the mode's
      // severity, so a PR cannot dodge the comparison by making its config unreadable.
      if (baseContainer !== null) findings = [lostAtHead(mode, "could not be read")];
    } else if ("container" in head) {
      findings = evaluateRules(candidate.kind, baseContainer, head.container, mode);
    } else if ("notFound" in head && baseContainer !== null) {
      // An opaque wrapper at head (an IIFE, an unknown call) around a config read at base: at the mode's severity.
      findings = [lostAtHead(mode, "not found")];
    }

    const kind = candidate.kind;
    // A root coverage.py file, in or out of the root, is compared by the effective comparison below, never per file.
    const root = isRootCoverageFile(candidate.path) || isRootCoverageFile(candidate.oldPath);
    if (hasCoverageSettings(kind) && !root) {
      const readCoverage = (text: { text: string } | { reason: string }): CoverageSide =>
        "reason" in text ? { refused: text.reason } : readCoverageConfig(kind, text.text);
      const baseCoverage = baseText === null ? null : readCoverage(baseText);
      const headCoverage = readCoverage(headText);
      const coverageRefusal =
        baseCoverage !== null && "refused" in baseCoverage
          ? baseCoverage
          : "refused" in headCoverage
            ? headCoverage
            : null;
      if (coverageRefusal !== null && !unavailable.has(candidate.path)) {
        unavailable.set(candidate.path, coverageRefusal.refused);
      }
      const baseSettings = baseCoverage !== null && "settings" in baseCoverage ? baseCoverage.settings : null;
      if ("settings" in headCoverage && (baseCoverage === null || baseSettings !== null)) {
        findings = [...findings, ...evaluateCoverageRules(baseSettings, headCoverage.settings, mode)];
      } else if (
        "refused" in headCoverage &&
        baseSettings !== null &&
        (baseSettings.run !== null || baseSettings.report !== null) &&
        findings.every((found) => !found.detail.startsWith("(config)"))
      ) {
        // The head's coverage settings could not be read after a base that was read: the same (config) finding, once
        // per path, so a PR cannot hide a loosened scope behind an unreadable file.
        findings = [...findings, lostAtHead(mode, "could not be read")];
      }
    }
    // After a base with no test settings (a new file, or one with no `test` key) only a refusal no honest config meets
    // counts, and only when no pass said more. A .coveragerc never holds test settings.
    if (kind !== "coveragerc" && "refused" in head && (base === null || !("refused" in base))) {
      const hidden = hiddenAtHead(mode, head.refused);
      if (hidden !== null && findings.every((found) => !found.detail.startsWith("(config)"))) {
        findings = [...findings, hidden];
      }
    }
    for (const found of findings) signals.push(signalOf(candidate.path, found));
  }

  let rootRead: string[] = [];
  if (sides !== null) {
    const effective = compareRootCoverage(sides, baseSide, headSide, mode, rootShadow);
    rootRead = effective.read;
    for (const file of effective.unavailable) if (!unavailable.has(file.path)) unavailable.set(file.path, file.reason);
    // One `(config)` per path from either pass: a head-lost or base-warn finding yields to the one the loop gave.
    const kept = effective.findings.filter(
      (found) =>
        found.kind === "rule" ||
        !signals.some((signal) => signal.path === found.path && signal.detail.startsWith("(config)")),
    );
    for (const found of kept) signals.push(signalOf(found.path, found));
  }

  return {
    signals: [...signals, ...nestedShadow],
    unavailable: [...unavailable]
      .map(([path, reason]) => ({ path, reason }))
      .sort((a, b) => byCodeUnit(a.path, b.path)),
    notRun: null,
    rootRead,
  };
}
