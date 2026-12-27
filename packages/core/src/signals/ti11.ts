import { BINARY_CHANGES_DETAIL } from "../binaryDetails.js";
import type { WorkflowLayout } from "../configChange/workflowLayout.js";
import type { DiffFile, DiffLineText } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import type { TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { isWorkflowFile } from "./signalFiles.js";
import { excusingWorkflows } from "./ti11Callers.js";
import {
  byBaseOf,
  type CoverageCandidate,
  classifyKey,
  coverageByBaseOf,
  DISABLING_IF,
  ifExpression,
  isTinyTimeout,
  isTrueValue,
  keptBy,
  NAMED_TEST_FILES,
  SENTENCES,
  withoutNamedTestFiles,
} from "./ti11Compare.js";
import { inPlaceContexts, inPlacePairs, oneLineRunCommand } from "./ti11InPlace.js";
import { testKeysOf } from "./ti11Keys.js";
import { lostWork } from "./ti11NewNodes.js";
import { judgeParsed, keptSets, netAddedRuns, netAddedWords, parseWorkflowFiles, type TI11Pool } from "./ti11Parsed.js";
import type { InPlaceContext } from "./ti11SameRun.js";
import { sameTestRun } from "./ti11SameRun.js";
import { flowItems, indentOf, keyValue, stripComment } from "./yamlLines.js";

/** A key that filters when a workflow runs, not a list of combinations to test. */
const NOT_A_MATRIX_KEY: ReadonlySet<string> = new Set([
  "on",
  "branches",
  "branches-ignore",
  "tags",
  "tags-ignore",
  "paths",
  "paths-ignore",
  "types",
  "runs-on",
  "needs",
  "labels",
]);

const PULL_REQUEST_TOKEN = /(?<![\w-])pull_request(?:_target)?(?![\w-])/;

/** Whether a line names a pull request event as a key, a list item or in the value of `on:`. */
function carriesPullRequestTrigger(line: string): boolean {
  const text = stripComment(line);
  if (/^['"]?pull_request(?:_target)?['"]?\s*:/.test(text)) return true;
  if (/^-\s+['"]?pull_request(?:_target)?['"]?$/.test(text)) return true;
  const on = /^(?:on|"on"|'on')\s*:\s*(.+)$/.exec(text);
  return on !== null && PULL_REQUEST_TOKEN.test(on[1] as string);
}

/** A `key: value` pair of a line as one comparable string, or null when the line is not one. */
function pairOf(line: string): string | null {
  const kv = keyValue(line);
  return kv === null ? null : `${kv.key}:${kv.value}`;
}

function flowOf(line: string): { key: string; items: Set<string> } | null {
  const kv = keyValue(line);
  if (kv === null || NOT_A_MATRIX_KEY.has(kv.key)) return null;
  const items = flowItems(kv.value);
  return items === null ? null : { key: kv.key, items: new Set(items) };
}

/**
 * Which added lines of a file read by its diff lines are a step's `run:` text: a line whose key is `run`, and the
 * consecutive added lines after an added `run: |` or `run: >` line that are blank or indented past its key (its block).
 * Only these may keep a test step removed from a parsed workflow: a PR decides which of its workflows cannot be parsed
 * (one YAML anchor is enough), so a text block under `env:` or a `with:` input there must not excuse it.
 */
function runShapedLines(added: readonly DiffLineText[]): boolean[] {
  const shaped = added.map(() => false);
  let block: { col: number; last: number } | null = null;
  for (const [index, entry] of added.entries()) {
    if (
      block !== null &&
      entry.line === block.last + 1 &&
      (entry.text.trim() === "" || indentOf(entry.text) > block.col)
    ) {
      shaped[index] = true;
      block.last = entry.line;
      continue;
    }
    block = null;
    const kv = keyValue(entry.text);
    if (kv === null || kv.key !== "run") continue;
    shaped[index] = true;
    if (/^[|>]/.test(kv.value)) block = { col: kv.indent, last: entry.line };
  }
  return shaped;
}

/**
 * The diff-line matrix rule: the first added one-line flow list whose key a removed flow list of the file also has, with
 * fewer distinct items than that removed list (the last removed one of the key). The line reading's only matrix rule, and
 * the floor of the parsed reading's, so that reading never misses a list this rule sees.
 */
function lineMatrixShrink(added: readonly DiffLineText[], removed: readonly DiffLineText[]): DiffLineText | undefined {
  const removedFlows = new Map<string, Set<string>>();
  for (const entry of removed) {
    const flow = flowOf(entry.text);
    if (flow !== null) removedFlows.set(flow.key, flow.items);
  }
  return added.find((entry) => {
    const flow = flowOf(entry.text);
    const before = flow === null ? undefined : removedFlows.get(flow.key);
    return flow !== null && before !== undefined && flow.items.size < before.size;
  });
}

/** The lines of the lists directly under a job's `strategy.matrix` in a parsed copy (none for an absent copy). */
function matrixLines(layout: WorkflowLayout | null): Set<number> {
  const lines = new Set<number>();
  for (const job of layout?.jobs.values() ?? []) for (const list of job.matrix.values()) lines.add(list.line);
  return lines;
}

/** One workflow file read by its diff lines, with the test keys of each of its lines. */
interface LineFile {
  file: DiffFile;
  added: DiffLineText[];
  removed: DiffLineText[];
  addedLineKeys: string[][];
  removedLineKeys: string[][];
}

/**
 * TI11, CI stopped running tests, from the changed workflow files (`.github/workflows/*.yml|yaml`). A workflow is read
 * in one of two ways, by its copies:
 *
 * - **Parsed copies (CORE-426; `ti11Parsed.ts`).** When every copy the entry needs is known (its merge-base copy at the
 *   old path unless the file is added, its HEAD copy at the new path unless the file is deleted or left the folder, each
 *   in the sources and followed by `readWorkflowLayout` with whole lines), the file is decided from the parsed copies:
 *   steps are paired by id, name, `run` text and place; only a step's `run:` text is a test command; the trigger rule
 *   compares the events of `on:` in the two copies; a reduced matrix list, a gained `continue-on-error: true`, a
 *   disabling `if:` or a `timeout-minutes` of 0 or 1 are read as a job's or a step's own key. A line past 400 characters
 *   and a file past 5000 lines hide nothing. Every rule keeps its sentence and level.
 * - **Diff lines (the rest of this comment).** A workflow with an unknown copy (no sources, an unavailable or dropped
 *   side, a path on no side, a shape the reader refuses) keeps the reading below, over the added and removed lines.
 *
 * Both readings share one pool: the added keys of every file keep a removed step moved elsewhere.
 *
 * Block rules take the effective mode: a removed test command that no workflow line of the diff adds again, and a
 * removed `pull_request` or `pull_request_target` trigger that the same file does not carry again. A test command is
 * compared by a key per test part of a `&&` or `;` chain: a package-manager script run keys on the script with its
 * workspace flags and arguments, a runner on its command without the launcher, so `npm run test` and `pnpm test` are
 * one command. A removed key is also kept by an added key that equals it plus flags that change only how the run
 * reports (the allow-list of `REPORT_FLAGS` and `REPORT_VALUE_NAMES`, and `-v` or `-q` for pytest, unittest, tox and
 * `go test`); anything else added (a path, `-k`, `|| true`, a flag that narrows coverage, another flag) is still a lost
 * step, except that a command read with certainty (`ti11Coverage.ts`: every coverage word has one plain shape, no `--`
 * word) that switches on a family of coverage is compared with the added commands that switch on the same set of
 * families and have the same stripped command and report flags: a scope that is no narrower (a widened, reordered or
 * removed `--flag=value` scope word) is kept, and a narrower one is one `warn` or `block` signal with its own sentence
 * (a narrowed coverage scope), not the removed-step signal; the comparison reads at most 16 added commands per base. A test job removed
 * from a workflow is a removal even when the change moves its tests elsewhere: the diff cannot show that another
 * workflow runs them, and nothing the pull request carries may loosen this block. The warn rules (a flow-list matrix that shrinks, an added `continue-on-error: true`, an added `if:` that is a literal false or
 * an event-name test leaving pull requests out, an added `timeout-minutes` of 0 or 1) stay `warn` in every mode, because
 * without context lines the line cannot be tied to a test step. One signal per rule per file, on its first matching
 * line; the detail is a fixed sentence. In the parsed reading a `continue-on-error: true` on a job or a step that is new
 * and took over no command and no action a changed workflow lost gives nothing (`ti11NewNodes.ts`).
 *
 * A further warn rule (`warn` in every mode, CORE-621) covers an added step that runs only named test files
 * (`npx vitest run src/one.test.ts`). It applies in a file that gives no removed-step signal and no narrowed-scope
 * signal, to the first added line
 * with a test key that holds a test-file token (a glob or a directory is not one, so it is not judged), and it has two
 * excuses: the key without those tokens is added on another line of the diff (a full run beside it), or the key itself
 * is removed elsewhere in the diff (the step moved); a removed step not kept gives the removed-step signal instead. The
 * first excuse is the exact key, not `keptBy`: a full run kept only with a report flag added does not excuse the step.
 *
 * The test keys of every added and removed workflow line are computed once per call, one `testKeysOf` per line, and
 * the added and the removed key sets are built from them; the rules above read those.
 *
 * A removed step is kept by the added keys of every workflow file but one (CORE-400 follow-up 5b): a local reusable
 * workflow (`on: workflow_call` and no event of its own) that no job of a readable workflow calls keeps only its own
 * removed steps (`excusingWorkflows`, which reads the head copies of the changed workflows in `sources`). Its steps run
 * only when a job calls it, so a step moved into it with no caller the diff or a head copy shows is a removal.
 *
 * A removed test command that those rules call lost and that has an added line at its position in the same changed block
 * (CORE-412; `inPlacePairs`: the same number of unchanged lines before it in the hunk, the n-th removed line with the
 * n-th added line) goes through the in-place rule, and the removed-step sentence is kept for the unpaired ones. A pair
 * is excused (no signal from that line) only when both lines are one-line `run:` steps (a parsed copy also reads a
 * `run:` block that holds one line as that line), `sameTestRun` reads both commands as the same test run (the same
 * family and arguments, every report flag of the removed command among the replacement's; a launcher, `python -m pytest`
 * and a root `package.json` script at HEAD are read), the file is not cut and the changed block holds no added
 * `continue-on-error: true` or disabling `if:` (those lines keep their own `warn`). Any other pair is one signal at the
 * mode's severity with the changed-command sentence, on the first such line. Reading a script needs the root
 * `package.json` and the file's own head copy in `sources.head`, and is withdrawn when the diff touches a root
 * package-manager config file, the head copy names a `working-directory` or an `npm_config_`, `yarn_` or `pnpm_config_`
 * setting, or (for bare `pnpm` and `yarn` before a runner) the scripts hold a script named after the runner. A `uv run`,
 * `poetry run` or `python -m` respelling gets no excuse when the diff touches a Python project file or a file named like
 * the module, with one exception in the parsed reading: `poetry run pytest` that became `uv run pytest` with the same
 * arguments, in a change that moves the project from Poetry to uv and shows nothing else `uv run` could start
 * (`ti11PoetryToUv.ts`, which reads the root `pyproject.toml` and `repoFiles`). The added partner of an excused command
 * is not judged by the named-test-files rule. Each paired line is judged once, each block's flag once and the root
 * scripts are read once per call; a script name's hop count (at most four) does not depend on the path that reached it.
 *
 * A workflow file that git shows as binary (a `-diff` or `binary` attribute, or non-text content; CORE-50) has no line
 * to read: whatever its status (added, modified, renamed or deleted) it is one signal at the mode's severity, with line
 * null and a fixed sentence. That pass runs before and outside the text rules below, which skip binary entries.
 */
export function detectTI11(
  diff: readonly DiffFile[],
  mode: "block" | "warn",
  sources?: TestSources,
  repoFiles?: readonly string[],
  wholeDiff?: readonly DiffFile[],
): TestIntegritySignal[] {
  const signals: TestIntegritySignal[] = [];
  for (const file of diff) {
    if (file.binary === true && (isWorkflowFile(file.path) || isWorkflowFile(file.oldPath))) {
      signals.push({ id: "TI11", severity: mode, path: file.path, line: null, detail: BINARY_CHANGES_DETAIL });
    }
  }
  const workflows = diff.filter(
    (file) => (isWorkflowFile(file.path) || isWorkflowFile(file.oldPath)) && file.binary !== true,
  );
  const { parsed, rest } = parseWorkflowFiles(workflows, sources);
  const files = rest.filter((file) => file.hunks !== undefined);
  const keyed: LineFile[] = files.map((file) => {
    const added: DiffLineText[] = (file.hunks ?? []).flatMap((hunk) => hunk.added);
    const removed: DiffLineText[] = (file.hunks ?? []).flatMap((hunk) => hunk.removed);
    return {
      file,
      added,
      removed,
      addedLineKeys: added.map((entry) => testKeysOf(entry.text)),
      removedLineKeys: removed.map((entry) => testKeysOf(entry.text)),
    };
  });
  const addedKeys = new Set<string>();
  const removedKeys = new Set<string>();
  for (const { addedLineKeys, removedLineKeys } of keyed) {
    for (const keys of addedLineKeys) for (const key of keys) addedKeys.add(key);
    for (const keys of removedLineKeys) for (const key of keys) removedKeys.add(key);
  }
  for (const workflow of parsed) {
    for (const key of workflow.addedKeys) addedKeys.add(key);
    for (const key of workflow.removedKeys) removedKeys.add(key);
  }
  // The added keys that may keep a removed step in any file: those of every file but an uncalled reusable workflow.
  const excusing = excusingWorkflows([...files, ...parsed.map((workflow) => workflow.file)], sources);
  const keptKeys = new Set<string>();
  for (const { file, addedLineKeys } of keyed) {
    if (!excusing.has(file.path)) continue;
    for (const keys of addedLineKeys) for (const key of keys) keptKeys.add(key);
  }
  // A parsed file adds only the keys more of its head steps run than its base steps: swapping two steps' `id` or `name`
  // re-pairs them but adds none, so it keeps no removed step elsewhere.
  for (const workflow of parsed) {
    if (!excusing.has(workflow.file.path)) continue;
    // The line reading knows words, not runs, so words answer it.
    for (const key of netAddedWords(workflow)) keptKeys.add(key);
  }
  const binaries = diff.filter(
    (file) => (isWorkflowFile(file.path) || isWorkflowFile(file.oldPath)) && file.binary === true,
  );
  let lost: ReadonlySet<string> | null | undefined;
  const pool: TI11Pool = {
    addedKeys,
    removedKeys,
    ...keptSets(keptKeys),
    words: keptSets(new Set()),
    excusing,
    lost: () => {
      if (lost === undefined) lost = lostWork(parsed, [...rest, ...binaries]);
      return lost;
    },
  };
  // A parsed workflow's removed step is kept only by the net additions of parsed files and by the `run:` lines of the
  // files read by their diff lines, never by their other added lines (fail closed: the PR picks which files are unknown).
  const parsedKeptKeys = new Set<string>();
  const parsedKeptWords = new Set<string>();
  for (const workflow of parsed) {
    if (!excusing.has(workflow.file.path)) continue;
    for (const key of netAddedRuns(workflow)) parsedKeptKeys.add(key);
    for (const key of netAddedWords(workflow)) parsedKeptWords.add(key);
  }
  for (const { file, added, addedLineKeys } of keyed) {
    if (!excusing.has(file.path)) continue;
    const shaped = runShapedLines(added);
    for (const [index, keys] of addedLineKeys.entries()) {
      if (!shaped[index]) continue;
      for (const key of keys) {
        parsedKeptKeys.add(key);
        parsedKeptWords.add(key);
      }
    }
  }
  const parsedPool: TI11Pool = {
    ...pool,
    ...keptSets(parsedKeptKeys),
    words: keptSets(parsedKeptWords),
  };
  const contextOf = inPlaceContexts(diff, sources, repoFiles, wholeDiff);

  // The line reading cannot see the step a line sits in (its `shell:`, say), so it never gets the Poetry-to-uv excuse.
  for (const lineFile of keyed) {
    signals.push(...judgeLines(lineFile, pool, mode, { ...contextOf(lineFile.file), poetryToUv: () => false }));
  }
  for (const workflow of parsed) {
    const found = judgeParsed(workflow, parsedPool, mode, contextOf(workflow.file));
    // The diff-line matrix rule is the parsed reading's floor: when the copies show no reduced list but the diff lines
    // do (a job that keeps its id adopting the base list, say), the file still gets its one matrix warn. The floor reads
    // only lines the copies place directly under a job's `strategy.matrix`, so a flow list under `with:` stays no matrix.
    if (!found.some((signal) => signal.detail === SENTENCES.matrix)) {
      const hunks = workflow.file.hunks ?? [];
      const headLists = matrixLines(workflow.head);
      const baseLists = matrixLines(workflow.base);
      const shrunk = lineMatrixShrink(
        hunks.flatMap((hunk) => hunk.added).filter((entry) => headLists.has(entry.line)),
        hunks.flatMap((hunk) => hunk.removed).filter((entry) => baseLists.has(entry.line)),
      );
      if (shrunk !== undefined) {
        found.push({
          id: "TI11",
          severity: "warn",
          path: workflow.file.path,
          line: shrunk.line,
          detail: SENTENCES.matrix,
        });
      }
    }
    signals.push(...found);
  }
  return signals.sort(
    (a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || byCodeUnit(a.detail, b.detail),
  );
}

/** The signals of one workflow file read by its added and removed lines. */
function judgeLines(
  { file, added, removed, addedLineKeys, removedLineKeys }: LineFile,
  pool: TI11Pool,
  mode: "block" | "warn",
  context: InPlaceContext,
): TestIntegritySignal[] {
  const signals: TestIntegritySignal[] = [];
  const path = file.path;
  const emit = (severity: "block" | "warn" | "info", line: number, detail: string) =>
    signals.push({ id: "TI11", severity, path, line, detail });

  const removedPairs = new Set(removed.map((entry) => pairOf(entry.text)));
  const newPair = (entry: DiffLineText, key: string): { value: string } | null => {
    const kv = keyValue(entry.text);
    if (kv === null || kv.key !== key || removedPairs.has(pairOf(entry.text))) return null;
    return { value: kv.value };
  };
  const isLenient = (entry: DiffLineText) => {
    const pair = newPair(entry, "continue-on-error");
    return pair !== null && isTrueValue(pair.value);
  };
  const isDisabling = (entry: DiffLineText) => {
    const pair = newPair(entry, "if");
    return pair !== null && DISABLING_IF.test(ifExpression(pair.value));
  };

  const own = pool.excusing.has(path) ? null : new Set(addedLineKeys.flat());
  const ownByBase = own === null ? new Map<string, string[][]>() : byBaseOf(own);
  const ownCoverage = own === null ? new Map<string, CoverageCandidate[]>() : coverageByBaseOf(own);
  const kept = (key: string) =>
    keptBy(key, pool.keptKeys, pool.keptByBase) || (own !== null && keptBy(key, own, ownByBase));

  // The in-place rule: a lost removed command with an added line at its position in the same changed block.
  const pairs = inPlacePairs(file.hunks ?? []);
  const cut = file.textTruncated === true || file.textLineCut === true;
  /** Whether a changed block holds an added line that neuters the step (computed once per block, on first need). */
  const neutered: (boolean | undefined)[] = [];
  const neuteredBlock = (block: number): boolean => {
    let flag = neutered[block];
    if (flag === undefined) {
      flag = (pairs.blocks[block] as DiffLineText[]).some((entry) => isLenient(entry) || isDisabling(entry));
      neutered[block] = flag;
    }
    return flag;
  };
  const excusedPartners = new Set<DiffLineText>();
  /** The outcome of a paired lost line: judged once per line, and only while no changed-command line is set. */
  const respelledSameRun = (line: DiffLineText, partner: DiffLineText, block: number): boolean => {
    const from = oneLineRunCommand(line.text);
    const to = oneLineRunCommand(partner.text);
    if (from === null || to === null || cut || neuteredBlock(block)) return false;
    if (!sameTestRun(from, to, context)) return false;
    excusedPartners.add(partner);
    return true;
  };

  let removedCommand: DiffLineText | undefined;
  let changedCommand: DiffLineText | undefined;
  let narrowedCommand: DiffLineText | undefined;
  for (
    let index = 0;
    index < removed.length &&
    (removedCommand === undefined || changedCommand === undefined || narrowedCommand === undefined);
    index++
  ) {
    const line = removed[index] as DiffLineText;
    let lostHere = false;
    for (const key of removedLineKeys[index] as string[]) {
      const verdict = classifyKey(key, kept, [pool.keptCoverage, ownCoverage]);
      if (verdict === "lost") lostHere = true;
      else if (verdict === "narrowed") narrowedCommand ??= line;
    }
    if (!lostHere) continue;
    const pair = pairs.partners.get(line);
    if (pair === undefined) removedCommand ??= line;
    else if (changedCommand === undefined && !respelledSameRun(line, pair.partner, pair.block)) changedCommand = line;
  }
  if (removedCommand !== undefined) emit(mode, removedCommand.line, SENTENCES.testStep);
  if (changedCommand !== undefined) emit(mode, changedCommand.line, SENTENCES.changed);
  if (narrowedCommand !== undefined) emit(mode, narrowedCommand.line, SENTENCES.coverage);

  if (removedCommand === undefined && changedCommand === undefined && narrowedCommand === undefined) {
    const named = added.find(
      (entry, index) =>
        !excusedPartners.has(entry) &&
        (addedLineKeys[index] as string[]).some((key) => {
          const full = withoutNamedTestFiles(key);
          if (full === null || pool.addedKeys.has(full)) return false;
          return !pool.removedKeys.has(key);
        }),
    );
    if (named !== undefined) emit("warn", named.line, NAMED_TEST_FILES);
  }

  const lostTrigger = removed.find((entry) => carriesPullRequestTrigger(entry.text));
  if (lostTrigger !== undefined && !added.some((entry) => carriesPullRequestTrigger(entry.text))) {
    emit(mode, lostTrigger.line, SENTENCES.trigger);
  }

  const shrunk = lineMatrixShrink(added, removed);
  if (shrunk !== undefined) emit("warn", shrunk.line, SENTENCES.matrix);

  const lenient = added.find(isLenient);
  if (lenient !== undefined) emit("warn", lenient.line, SENTENCES.continueOnError);

  const disabled = added.find(isDisabling);
  if (disabled !== undefined) emit("warn", disabled.line, SENTENCES.condition);

  const rushed = added.find((entry) => {
    const pair = newPair(entry, "timeout-minutes");
    return pair !== null && isTinyTimeout(pair.value);
  });
  if (rushed !== undefined) emit("warn", rushed.line, SENTENCES.timeout);
  return signals;
}

export function runsTestCommand(line: string): boolean {
  return testKeysOf(line).length > 0;
}
