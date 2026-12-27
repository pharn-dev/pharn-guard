import {
  readWorkflowLayout,
  type WorkflowJob,
  type WorkflowKey,
  type WorkflowLayout,
  type WorkflowStep,
} from "../configChange/workflowLayout.js";
import type { DiffFile, DiffLineText } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { isWorkflowFile } from "./signalFiles.js";
import {
  byBaseOf,
  type CoverageCandidate,
  classifyKey,
  coverageByBaseOf,
  DISABLING_IF,
  ifExpressionWhole,
  isTinyTimeout,
  isTrueValue,
  keptBy,
  NAMED_TEST_FILES,
  SENTENCES,
  withoutNamedTestFiles,
} from "./ti11Compare.js";
import { blockNumbers } from "./ti11InPlace.js";
import { heldKey, testKeysOfWhole, unheldKey } from "./ti11Keys.js";
import { liveLines } from "./ti11LiveLines.js";
import { isNewJob, isNewStep } from "./ti11NewNodes.js";
import { type KeptRun, type StepRun, settingChanges } from "./ti11RunSettings.js";
import type { InPlaceContext } from "./ti11SameRun.js";
import { isPoetryToUvPytest, sameTestRun } from "./ti11SameRun.js";
import { settingsComparer, type WorkflowCopy } from "./ti11Settings.js";
import { type Pairing, pairLayouts } from "./ti11Steps.js";
import { keyValue } from "./yamlLines.js";

/**
 * TI11 decided from the parsed copies of a changed workflow (CORE-426), at the merge base and at HEAD, read by
 * `readWorkflowLayout` with whole lines. A workflow is parsed when every copy it needs is known: the base copy at
 * `oldPath` unless the entry is added, the head copy at `path` when that is a workflow file and the entry is not deleted.
 * A copy that is not needed is absent (a value of its own, an empty workflow). A needed copy is unknown when there are no
 * sources, its side is unavailable, its path was dropped, it is on no available side, or the reader returns null; one
 * unknown copy sends that file to the diff-line reading (`ti11.ts`).
 *
 * The rules keep the conditions, sentences and levels of the diff-line reading but read steps instead of lines: a test
 * step is its `run:` text, so a line under `with:` or `env:`, a comment or an unrelated key never counts. Steps pair by
 * `ti11Steps.ts`. All linear in the copies: no helper here backtracks over a run of white space.
 */

/**
 * One run line of a step with the test keys it holds. A command in a heredoc, in a string or after an `exit` gives a held
 * key (`heldKey`), which is another key than that of the command that runs (`ti11LiveLines.ts`).
 */
interface KeyedLine {
  line: number;
  keys: string[];
}

/** The workflow files of a diff whose copies decide, with the keys they remove and add. */
export interface ParsedWorkflow {
  file: DiffFile;
  base: WorkflowLayout | null;
  head: WorkflowLayout | null;
  pairing: Pairing | null;
  /** Whether everything beside the `run:` of two paired steps is the same text; null without both copies. */
  sameSettings: ReturnType<typeof settingsComparer> | null;
  /** The keys on `run` lines of head steps that their counterpart lacks (all of them when there is none). */
  addedKeys: Set<string>;
  /** The keys on `run` lines of base steps that their counterpart lacks. */
  removedKeys: Set<string>;
  /**
   * The keys more head steps run than base steps (a multiset of steps per key, which pairing cannot change): only these
   * may keep a removed test step, in this file or another. Swapping two steps' `id` or `name` adds none.
   */
  netAddedKeys: Set<string>;
  /** For each base step, the keys it loses that a head step of the same file gains (the same job's first), with that step. */
  madeUp: Map<WorkflowStep, Map<string, HeadRun>>;
  /** The two copies when both are known. */
  copies: { base: WorkflowCopy; head: WorkflowCopy } | null;
  keyed: (step: WorkflowStep) => KeyedStep;
}

/** A head step that gains a key, with its job. */
interface HeadRun {
  step: WorkflowStep;
  job: WorkflowJob;
}

/**
 * The keys of a step's run lines. `all` holds the held form of every key that runs too, because a command that runs still
 * holds its words: a heredoc that became a command loses nothing, and a command that became a heredoc loses its key.
 */
interface KeyedStep {
  lines: KeyedLine[];
  all: Set<string>;
}

function keyedStep(step: WorkflowStep): KeyedStep {
  const all = new Set<string>();
  const live = liveLines(
    step.runLine !== null ? [step.keys.get("run")?.value ?? ""] : step.runLines.map((l) => l.text),
  );
  const lines = step.runLines.map((entry, index) => {
    const read = live[index];
    // Every command of the line counts as words, so losing the words is always a loss, however the script was read; one
    // that runs counts as a run too. The reading can only add a finding: words that stay and no longer run.
    const words = testKeysOfWhole(step.runLine === null ? entry.text : (step.keys.get("run")?.value ?? ""));
    const runs = new Set(read === null || read === undefined || read.held ? [] : testKeysOfWhole(read.text));
    for (const key of words) all.add(heldKey(key));
    for (const key of runs) all.add(key);
    return { line: entry.line, keys: words.map((key) => (runs.has(key) ? key : heldKey(key))) };
  });
  return { lines, all };
}

/** Added keys that may keep a removed one, grouped as `keptBy` and `classifyKey` read them. */
export interface KeptSets {
  keptKeys: ReadonlySet<string>;
  keptByBase: ReadonlyMap<string, string[][]>;
  keptCoverage: ReadonlyMap<string, CoverageCandidate[]>;
}

export const keptSets = (keptKeys: ReadonlySet<string>): KeptSets => ({
  keptKeys,
  keptByBase: byBaseOf(keptKeys),
  keptCoverage: coverageByBaseOf(keptKeys),
});

/**
 * The net additions of a parsed file whose command runs and whose words were added too. Both must hold: a command that
 * was text and runs now adds a run but no words, so it cannot stand for a run that was removed elsewhere (CORE-1607).
 */
export function netAddedRuns(workflow: ParsedWorkflow): string[] {
  return [...workflow.netAddedKeys].filter((key) => unheldKey(key) === null && workflow.netAddedKeys.has(heldKey(key)));
}

/** The commands whose words more head steps than base steps hold, run or not. */
export const netAddedWords = (workflow: ParsedWorkflow): string[] =>
  [...workflow.netAddedKeys].flatMap((key) => unheldKey(key) ?? []);

/** The sets one call builds from every workflow file and the rules read. */
export interface TI11Pool {
  /** The added keys of every file, and its removed keys: the named-files rule excuses by these. */
  addedKeys: ReadonlySet<string>;
  removedKeys: ReadonlySet<string>;
  /**
   * The added keys of the files that may keep a removed step (`excusingWorkflows`), grouped as `keptBy` reads them: every
   * added line's keys of a file read by its lines, a parsed file's net additions (`netAddedKeys`).
   */
  keptKeys: ReadonlySet<string>;
  keptByBase: ReadonlyMap<string, string[][]>;
  keptCoverage: ReadonlyMap<string, CoverageCandidate[]>;
  /** The same over the words alone, run or not (`netAddedWords`): what a command that was only text is compared with. */
  words: KeptSets;
  excusing: ReadonlySet<string>;
  /** What the steps of every changed workflow lost (`lostWork`), read on first need; the line reading never asks. */
  lost: () => ReadonlySet<string> | null;
}

interface SideIndex {
  texts: Map<string, string>;
  dropped: Set<string>;
  layouts: Map<string, WorkflowLayout | null>;
}

function indexSide(side: TestSourceSide | undefined): SideIndex | null {
  if (side === undefined || "unavailable" in side) return null;
  return {
    texts: new Map(side.files.map((file) => [file.path, file.text])),
    dropped: new Set(side.dropped.map((drop) => drop.path)),
    layouts: new Map(),
  };
}

/** The layout of a copy and its text, or "unknown" when the copy cannot be used. */
function copyOf(index: SideIndex | null, path: string): WorkflowCopy | "unknown" {
  if (index === null || index.dropped.has(path)) return "unknown";
  const text = index.texts.get(path);
  if (text === undefined) return "unknown";
  let layout = index.layouts.get(path);
  if (layout === undefined) {
    layout = readWorkflowLayout(text, { wholeLines: true });
    index.layouts.set(path, layout);
  }
  return layout === null ? "unknown" : { layout, text };
}

/**
 * Splits the workflow entries into those decided by their parsed copies and the rest. An entry is parsed when every copy
 * it needs is known; the rest keep the diff-line reading.
 */
export function parseWorkflowFiles(
  files: readonly DiffFile[],
  sources: TestSources | undefined,
): { parsed: ParsedWorkflow[]; rest: DiffFile[] } {
  const baseIndex = indexSide(sources?.base);
  const headIndex = indexSide(sources?.head);
  const parsed: ParsedWorkflow[] = [];
  const rest: DiffFile[] = [];
  for (const file of files) {
    const needBase = file.status !== "added";
    const needHead = file.status !== "deleted" && isWorkflowFile(file.path);
    const base = needBase ? copyOf(baseIndex, file.oldPath) : null;
    const head = needHead ? copyOf(headIndex, file.path) : null;
    if (base === "unknown" || head === "unknown") rest.push(file);
    else parsed.push(describe(file, base, head));
  }
  return { parsed, rest };
}

function describe(file: DiffFile, baseCopy: WorkflowCopy | null, headCopy: WorkflowCopy | null): ParsedWorkflow {
  const base = baseCopy === null ? null : baseCopy.layout;
  const head = headCopy === null ? null : headCopy.layout;
  const sameSettings = baseCopy === null || headCopy === null ? null : settingsComparer(baseCopy, headCopy);
  const memo = new Map<WorkflowStep, KeyedStep>();
  const keyed = (step: WorkflowStep) => {
    let held = memo.get(step);
    if (held === undefined) {
      held = keyedStep(step);
      memo.set(step, held);
    }
    return held;
  };
  const pairing = base !== null && head !== null ? pairLayouts(base, head) : null;
  const addedKeys = new Set<string>();
  const removedKeys = new Set<string>();
  /** Per key, the head steps that gain it, each with the base job of its job (undefined when the job has none). */
  const gains = new Map<string, (HeadRun & { jobBase: WorkflowJob | undefined })[]>();
  /** Per key, the base steps that lose it, each with its job. */
  const losses = new Map<string, { step: WorkflowStep; job: WorkflowJob }[]>();
  if (head !== null) {
    for (const job of head.jobs.values()) {
      const jobBase = pairing?.baseJobOf.get(job);
      for (const step of job.steps) {
        const partner = pairing?.baseStepOf.get(step);
        const had = partner === undefined ? null : keyed(partner).all;
        for (const key of keyed(step).all) {
          if (had?.has(key)) continue;
          addedKeys.add(key);
          const list = gains.get(key);
          const gain = { step, job, jobBase };
          if (list === undefined) gains.set(key, [gain]);
          else list.push(gain);
        }
      }
    }
  }
  if (base !== null) {
    for (const job of base.jobs.values()) {
      for (const step of job.steps) {
        const partner = pairing?.headStepOf.get(step);
        const has = partner === undefined ? null : keyed(partner).all;
        for (const key of keyed(step).all) {
          if (has?.has(key)) continue;
          removedKeys.add(key);
          const list = losses.get(key);
          if (list === undefined) losses.set(key, [{ step, job }]);
          else list.push({ step, job });
        }
      }
    }
  }
  // A step that holds a key on both sides of a pair cancels, so a key's gains minus its losses is the number of head steps
  // that run it minus the number of base steps: the multiset count. Each gain makes up one loss of the same key, a loss in
  // the gain's own job first; a gain left over is a net addition.
  const netAddedKeys = new Set<string>();
  const madeUp = new Map<WorkflowStep, Map<string, HeadRun>>();
  const makeUp = (step: WorkflowStep, key: string, by: HeadRun) => {
    const keys = madeUp.get(step);
    if (keys === undefined) madeUp.set(step, new Map([[key, by]]));
    else keys.set(key, by);
  };
  for (const [key, gained] of gains) {
    const lost = losses.get(key) ?? [];
    const taken = lost.map(() => false);
    const byJob = new Map<WorkflowJob, { at: number[]; next: number }>();
    for (const [at, loss] of lost.entries()) {
      const queue = byJob.get(loss.job);
      if (queue === undefined) byJob.set(loss.job, { at: [at], next: 0 });
      else queue.at.push(at);
    }
    const spare: HeadRun[] = [];
    for (const gain of gained) {
      const queue = gain.jobBase === undefined ? undefined : byJob.get(gain.jobBase);
      if (queue === undefined || queue.next >= queue.at.length) {
        spare.push(gain);
        continue;
      }
      const at = queue.at[queue.next] as number;
      queue.next += 1;
      taken[at] = true;
      makeUp((lost[at] as { step: WorkflowStep }).step, key, gain);
    }
    let used = 0;
    for (let at = 0; at < lost.length && used < spare.length; at++) {
      if (taken[at]) continue;
      makeUp((lost[at] as { step: WorkflowStep }).step, key, spare[used] as HeadRun);
      used += 1;
    }
    if (used < spare.length) netAddedKeys.add(key);
  }
  const copies = baseCopy === null || headCopy === null ? null : { base: baseCopy, head: headCopy };
  return { file, base, head, pairing, sameSettings, addedKeys, removedKeys, netAddedKeys, madeUp, copies, keyed };
}

const TRIGGERS: readonly string[] = ["pull_request", "pull_request_target"];

/** The three gains a job or a step can have, each as the line of the first key that is gained. */
interface Gains {
  continueOnError: number | null;
  condition: number | null;
  timeout: number | null;
}

const lowest = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : Math.min(a, b);

/**
 * The gains of a job or step: each of `continue-on-error: true`, a disabling `if:` and a `timeout-minutes` of at most 1
 * that the node has itself and its counterpart lacks with the same value (or that has no counterpart).
 */
function gainsOf(own: ReadonlyMap<string, WorkflowKey>, before: ReadonlyMap<string, WorkflowKey> | undefined): Gains {
  const gained = (name: string, holds: (value: string) => boolean): number | null => {
    const key = own.get(name);
    if (key === undefined || !holds(key.value)) return null;
    const had = before?.get(name);
    return had !== undefined && had.value === key.value ? null : key.line;
  };
  return {
    continueOnError: gained("continue-on-error", isTrueValue),
    condition: gained("if", (value) => DISABLING_IF.test(ifExpressionWhole(value))),
    timeout: gained("timeout-minutes", isTinyTimeout),
  };
}

const anyGain = (gains: Gains): boolean =>
  gains.continueOnError !== null || gains.condition !== null || gains.timeout !== null;

/**
 * The base and head lines of every changed block of the diff that also adds `continue-on-error: true` or a disabling
 * `if:` (G2-1), read as the diff-line reading's same-run gate reads a block: the changed lines at one position of a hunk
 * (the same number of unchanged lines before them, `blockNumbers`), whichever step their keys belong to. A key-value
 * pair the file also removes is moved, not added. A hunk whose line numbers do not add up is skipped, as there.
 */
function neuteredBlockLines(file: DiffFile): { base: Set<number>; head: Set<number> } {
  const hunks = file.hunks ?? [];
  const pairOf = (entry: DiffLineText): string | null => {
    const kv = keyValue(entry.text);
    return kv === null ? null : `${kv.key}:${kv.value}`;
  };
  const removedPairs = new Set<string>();
  for (const hunk of hunks) {
    for (const entry of hunk.removed) {
      const pair = pairOf(entry);
      if (pair !== null) removedPairs.add(pair);
    }
  }
  const neuters = (entry: DiffLineText): boolean => {
    const kv = keyValue(entry.text);
    if (kv === null || removedPairs.has(`${kv.key}:${kv.value}`)) return false;
    if (kv.key === "continue-on-error") return isTrueValue(kv.value);
    return kv.key === "if" && DISABLING_IF.test(ifExpressionWhole(kv.value));
  };
  const base = new Set<number>();
  const head = new Set<number>();
  for (const hunk of hunks) {
    const removedAt = blockNumbers(hunk.removed, hunk.oldStart);
    const addedAt = blockNumbers(hunk.added, hunk.newStart);
    if (removedAt === null || addedAt === null) continue;
    const hit = new Set<number>();
    for (const [index, entry] of hunk.added.entries()) if (neuters(entry)) hit.add(addedAt[index] as number);
    if (hit.size === 0) continue;
    for (const [index, entry] of hunk.removed.entries()) if (hit.has(removedAt[index] as number)) base.add(entry.line);
    for (const [index, entry] of hunk.added.entries()) if (hit.has(addedAt[index] as number)) head.add(entry.line);
  }
  return { base, head };
}

/**
 * The one command line of a step's `run:` and the lines it stands on: a one-line `run:`, or a block (`run: |`, `run: >`)
 * with exactly one line that is not blank, whose header line is a line of it too. Null for a block of two or more lines,
 * a comment line included. The reader refuses a copy with another line break in it (a lone CR, U+2028), so one line of
 * the layout is one line to YAML.
 */
function soleCommand(step: WorkflowStep): { text: string; lines: number[] } | null {
  const run = step.keys.get("run");
  if (run === undefined) return null;
  if (step.runLine !== null) return { text: run.value, lines: [step.runLine] };
  const only = step.runLines[0];
  if (!step.runBlock || step.runLines.length !== 1 || only === undefined) return null;
  return { text: only.text, lines: [run.line, only.line] };
}

/**
 * The most items of each key's matrix list among the base lists that lost their job: a list whose job has no counterpart
 * (its id changed, or it was deleted), or whose counterpart has no list under that key (job ids swapped, a matrix moved
 * to another job). A head list with no counterpart list is compared with these, so renaming jobs, adding or deleting
 * others, or giving a job another's `name:` never hides a list that lost values. Only the matrix rule reads this; every
 * other rule pairs jobs by id alone.
 */
function orphanedMatrixLists(base: WorkflowLayout | null, pairing: Pairing | null): Map<string, number> {
  const most = new Map<string, number>();
  if (base === null) return most;
  for (const job of base.jobs.values()) {
    const partner = pairing?.headJobOf.get(job);
    for (const [key, list] of job.matrix) {
      if (partner?.matrix.has(key)) continue;
      most.set(key, Math.max(most.get(key) ?? 0, list.items));
    }
  }
  return most;
}

/** The signals of one parsed workflow, from the copies and the pool of the whole call. */
export function judgeParsed(
  workflow: ParsedWorkflow,
  pool: TI11Pool,
  mode: "block" | "warn",
  context: InPlaceContext,
): TestIntegritySignal[] {
  const { file, base, head, pairing, keyed } = workflow;
  const signals: TestIntegritySignal[] = [];
  const emit = (severity: "block" | "warn", line: number, detail: string) =>
    signals.push({ id: "TI11", severity, path: file.path, line, detail });

  const excusing = pool.excusing.has(file.path);
  /** `classifyKey` over the pool and, for a file that keeps only its own steps, over its own additions. */
  const verdictOver = (sets: KeptSets, own: KeptSets) => (key: string) =>
    classifyKey(
      key,
      (other) => keptBy(other, sets.keptKeys, sets.keptByBase) || keptBy(other, own.keptKeys, own.keptByBase),
      [sets.keptCoverage, own.keptCoverage],
    );
  const verdictOfRun = verdictOver(pool, keptSets(new Set(excusing ? [] : netAddedRuns(workflow))));
  const verdictOfWords = verdictOver(pool.words, keptSets(new Set(excusing ? [] : netAddedWords(workflow))));
  const cut = file.textTruncated === true || file.textLineCut === true;

  const headJobOf = (job: WorkflowJob): WorkflowJob | undefined => pairing?.headJobOf.get(job);
  const baseJobOf = (job: WorkflowJob): WorkflowJob | undefined => pairing?.baseJobOf.get(job);
  /** The head step of a base step's job pair, with its job, when a respelled command could be excused. */
  const excused = new Set<WorkflowStep>();
  /** The lines of the changed blocks that withdraw the excuse, as in the diff-line reading (computed on first need). */
  let neutered: { base: Set<number>; head: Set<number> } | undefined;
  const respelledSameRun = (baseStep: WorkflowStep, headStep: WorkflowStep, headJob: WorkflowJob): boolean => {
    const from = soleCommand(baseStep);
    const to = soleCommand(headStep);
    if (cut || from === null || to === null) return false;
    neutered ??= neuteredBlockLines(file);
    const { base: neuteredBase, head: neuteredHead } = neutered;
    if (from.lines.some((line) => neuteredBase.has(line)) || to.lines.some((line) => neuteredHead.has(line)))
      return false;
    const baseJob = baseJobOf(headJob);
    const stepGains = gainsOf(headStep.keys, pairing?.baseStepOf.get(headStep)?.keys);
    const jobGains = gainsOf(headJob.keys, baseJob?.keys);
    if (anyGain(stepGains) || anyGain(jobGains)) return false;
    // A respelled block and a move from Poetry to uv were findings whatever stood beside them, so both are excused only
    // when nothing but the command changed: the settings around it and the files its arguments name.
    const alone = () =>
      workflow.sameSettings?.(baseStep, headStep, headJob) === true && !context.namesChangedPath(from.text);
    const isBlock = baseStep.runBlock || headStep.runBlock;
    if (isBlock && !(context.blockLeftAlone() && alone())) return false;
    const held: InPlaceContext = {
      ...context,
      ...(isBlock
        ? {
            scripts: context.blockScripts,
            // `npm test` may hide the pytest command, so what it resolves to is asked too.
            refusesRun: ({ family, args }) =>
              family === "pytest" && context.namesChangedPath([family, ...args].join(" ")),
          }
        : {}),
      // The move to uv is asked about over the whole change too, so marking its project files vendored skips no check.
      ...(isBlock || isPoetryToUvPytest(from.text, to.text) ? { pythonTouched: context.pythonTouchedAnywhere } : {}),
      poetryToUv: () => alone() && context.poetryToUv(),
    };
    if (!sameTestRun(from.text, to.text, held)) return false;
    excused.add(headStep);
    return true;
  };

  let removedStep: number | null = null;
  let changedCommand: number | null = null;
  let narrowedCommand: number | null = null;
  /** Where each test command that still runs in this file ran, and the step that runs it or took it over. */
  const kepts: KeptRun[] = [];
  const seen = new Map<WorkflowStep, Set<string>>();
  const keep = (key: string, baseStep: WorkflowStep, baseJob: WorkflowJob, by: HeadRun) => {
    const keys = seen.get(baseStep) ?? new Set<string>();
    seen.set(baseStep, keys);
    // One step that runs a command twice is one run: its settings are the same for both.
    if (keys.has(key)) return;
    keys.add(key);
    kepts.push({ key, baseStep, baseJob, headStep: by.step, headJob: by.job });
  };
  if (base !== null) {
    for (const job of base.jobs.values()) {
      const jobHead = headJobOf(job);
      for (const step of job.steps) {
        const partner = pairing?.headStepOf.get(step);
        const had = partner === undefined ? null : keyed(partner).all;
        const madeUp = workflow.madeUp.get(step);
        let lostLine: number | null = null;
        for (const entry of keyed(step).lines) {
          for (const key of entry.keys) {
            const words = unheldKey(key);
            // A command that ran must still run, and its words must still be there: the words alone are what this rule
            // compared before it read which lines run, so nothing it reported then is lost.
            const stays = (one: string) => had?.has(one) === true || madeUp?.has(one) === true;
            if (words === null) {
              const by = madeUp?.get(key);
              if (had?.has(key) && partner !== undefined && jobHead !== undefined) {
                keep(key, step, job, { step: partner, job: jobHead });
              } else if (by !== undefined) keep(key, step, job, by);
              if (stays(key) && stays(heldKey(key))) continue;
            } else if (stays(key)) continue;
            const verdict = words === null ? verdictOfRun(key) : verdictOfWords(words);
            if (verdict === "narrowed") narrowedCommand = lowest(narrowedCommand, entry.line);
            else if (verdict === "lost") lostLine = lowest(lostLine, entry.line);
          }
        }
        if (lostLine === null) continue;
        if (partner === undefined || jobHead === undefined) removedStep = lowest(removedStep, lostLine);
        else if (respelledSameRun(step, partner, jobHead)) {
          kepts.push({ key: null, baseStep: step, baseJob: job, headStep: partner, headJob: jobHead });
        } else changedCommand = lowest(changedCommand, lostLine);
      }
    }
  }
  if (removedStep !== null) emit(mode, removedStep, SENTENCES.testStep);
  if (changedCommand !== null) emit(mode, changedCommand, SENTENCES.changed);
  if (narrowedCommand !== null) emit(mode, narrowedCommand, SENTENCES.coverage);

  if (removedStep === null && changedCommand === null && narrowedCommand === null && head !== null) {
    let named: number | null = null;
    for (const job of head.jobs.values()) {
      for (const step of job.steps) {
        if (excused.has(step)) continue;
        const partner = pairing?.baseStepOf.get(step);
        const had = partner === undefined ? null : keyed(partner).all;
        for (const entry of keyed(step).lines) {
          const fires = entry.keys.some((key) => {
            if (had?.has(key)) return false;
            const full = withoutNamedTestFiles(key);
            if (full === null || pool.addedKeys.has(full)) return false;
            return !pool.removedKeys.has(key);
          });
          if (fires) named = lowest(named, entry.line);
        }
      }
    }
    if (named !== null) emit("warn", named, NAMED_TEST_FILES);
  }

  if (base !== null) {
    const headEvents = new Set((head?.events ?? []).map((event) => event.name));
    const lost = new Set(
      base.events.filter((event) => TRIGGERS.includes(event.name) && !headEvents.has(event.name)).map((e) => e.name),
    );
    let line: number | null = null;
    for (const event of base.events) if (lost.has(event.name)) line = lowest(line, event.line);
    // The sentence names what was lost: `pull_request`, `pull_request_target`, or both.
    const detail =
      lost.size === 2 ? SENTENCES.triggerBoth : lost.has("pull_request") ? SENTENCES.trigger : SENTENCES.triggerTarget;
    if (line !== null) emit(mode, line, detail);
  }

  if (head !== null) {
    let shrunk: number | null = null;
    const gains: Gains = { continueOnError: null, condition: null, timeout: null };
    const add = (more: Gains) => {
      gains.continueOnError = lowest(gains.continueOnError, more.continueOnError);
      gains.condition = lowest(gains.condition, more.condition);
      gains.timeout = lowest(gains.timeout, more.timeout);
    };
    const orphaned = orphanedMatrixLists(base, pairing);
    for (const job of head.jobs.values()) {
      const jobBase = baseJobOf(job);
      for (const [key, list] of job.matrix) {
        const before = jobBase?.matrix.get(key)?.items ?? orphaned.get(key);
        if (before !== undefined && before > list.items) shrunk = lowest(shrunk, list.line);
      }
      // `continue-on-error: true` on a new job or step that took no work over is dropped, that key alone.
      const ofJob = gainsOf(job.keys, jobBase?.keys);
      if (ofJob.continueOnError !== null && isNewJob(workflow, job, pool.lost)) ofJob.continueOnError = null;
      add(ofJob);
      for (const step of job.steps) {
        const ofStep = gainsOf(step.keys, pairing?.baseStepOf.get(step)?.keys);
        if (ofStep.continueOnError !== null && isNewStep(workflow, job, step, pool.lost)) ofStep.continueOnError = null;
        add(ofStep);
      }
    }
    // A test command that still runs is followed to the step and job that run it now, whatever their ids and names: what
    // those have and the ones that ran it before had not is gained (two job ids or two step names swapped, CORE-1607).
    if (workflow.copies !== null) {
      const headRuns = new Map<string, StepRun[]>();
      for (const job of head.jobs.values()) {
        for (const step of job.steps) {
          for (const key of keyed(step).all) {
            if (unheldKey(key) !== null) continue;
            const list = headRuns.get(key);
            if (list === undefined) headRuns.set(key, [{ step, job }]);
            else list.push({ step, job });
          }
        }
      }
      const changes = settingChanges(workflow.copies.base, workflow.copies.head, kepts, headRuns);
      const jobPairs = new Set<string>();
      for (const { baseStep, baseJob, headStep, headJob } of changes.runs) {
        const jobs = `${baseJob.id}\n${headJob.id}`;
        if (!jobPairs.has(jobs)) add(gainsOf(headJob.keys, baseJob.keys));
        jobPairs.add(jobs);
        add(gainsOf(headStep.keys, baseStep.keys));
      }
      if (changes.run !== null) emit(mode, changes.run, SENTENCES.settings);
      if (changes.place !== null) emit("warn", changes.place, SENTENCES.place);
      // One finding for a condition: the sentence of a disabling one says more.
      if (changes.condition !== null && gains.condition === null) {
        emit("warn", changes.condition, SENTENCES.testCondition);
      }
    }
    if (shrunk !== null) emit("warn", shrunk, SENTENCES.matrix);
    if (gains.continueOnError !== null) emit("warn", gains.continueOnError, SENTENCES.continueOnError);
    if (gains.condition !== null) emit("warn", gains.condition, SENTENCES.condition);
    if (gains.timeout !== null) emit("warn", gains.timeout, SENTENCES.timeout);
  }
  return signals;
}
