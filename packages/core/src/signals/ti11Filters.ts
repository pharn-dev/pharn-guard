import { readWorkflowLayout } from "../configChange/workflowLayout.js";
import type { DiffFile, DiffLineText } from "../diff/unified.js";
import { compileGlob } from "../glob.js";
import type { TestIntegritySignal } from "../report.js";
import type { TestSourceSide, TestSources } from "../testSources.js";
import { byCodeUnit } from "../text.js";
import { filterIsTotal, type PathFilterKind } from "./filterTotality.js";
import { isWorkflowFile } from "./signalFiles.js";
import { runsTestCommand } from "./ti11.js";
import {
  type EventFilterKind,
  type PullRequestTrigger,
  readWorkflowEventFilters,
  readWorkflowFilters,
  type WorkflowEventFilters,
  type WorkflowFilters,
  type WorkflowPathFilter,
} from "./workflowFilters.js";
import { fallbackTokens } from "./workflowFilterTokens.js";
import { flowItems, stripComment, unquote } from "./yamlLines.js";

const READABLE =
  "A pull_request or pull_request_target path filter in a workflow that runs tests now matches every path, so the workflow no longer runs on pull requests.";
const FALLBACK =
  "A workflow that could not be read in full gains a path filter or glob that may match every path, or loses a line of a pull request path filter, so it may no longer run on pull requests.";

const TYPES =
  "The pull request trigger of a workflow that runs tests no longer covers opened or updated pull requests, so the tests do not run on them.";
const NO_FILE =
  "A pull request path filter in a workflow that runs tests now matches no file of the repository, so the workflow no longer runs on pull requests.";
const BRANCHES =
  "A pull request branch filter in a workflow that runs tests now names no usual default branch, so the workflow may not run on pull requests.";

const TRIGGERS: readonly PullRequestTrigger[] = ["pull_request", "pull_request_target"];
const TOTAL_GLOBS: ReadonlySet<string> = new Set(["**", "**/*", "**/**"]);

/**
 * TI11, a pull request path filter that matches every path (CORE-622): a workflow whose `pull_request` or
 * `pull_request_target` trigger carries `paths-ignore: ['**']` (or the other total spellings of `filterIsTotal`) no
 * longer runs on pull requests, so its tests never run. At most one signal per workflow file, with the mode's severity
 * and a fixed sentence that quotes nothing from the workflow. The registry's TI11 message and fix hint are reused, so
 * severity, the input-over-config precedence and the policy-only-raises rule follow TI11's existing path.
 *
 * Each added, modified or renamed workflow is judged on one of two paths, by whether its HEAD copy is "read in full":
 * the sources hold its text and `readWorkflowFilters` follows it.
 *
 * - Readable (the HEAD copy is read in full). For each of the two triggers: when the base copy is read in full too, the
 *   trigger counts when the base is not total under it and HEAD is, whether the diff adds lines or only removes them. A
 *   trigger the base copy does not carry, or carries with no filter, is not total there, so a trigger added with a
 *   total filter counts. With no base copy read in full, the trigger counts when HEAD is total under it and an added
 *   line is the key line or an item line of a filter under it. A filter key repeated under one trigger is total when
 *   any copy is. If a trigger counts and the workflow runs tests (a line of the HEAD or the base text that
 *   `runsTestCommand` accepts, a copy the reader refused included) there is one signal, on the lowest HEAD line of a
 *   total filter key under a counting trigger. A readable HEAD with no counting trigger gives nothing.
 * - Fallback (the HEAD copy is not read in full: no sources, an unavailable or dropped or missing copy, or a shape the
 *   reader refuses). "Runs tests" is not required, because the copy that would show it may be the missing one. The added
 *   lines are scanned in order with `fallbackTokens`, and the first hit gives one signal at that line. A hit is (a) a
 *   token that is `**`, `**` plus `/*`, or `**` plus `/**`, or one of them behind `!`, under any key; (b) a `paths` or
 *   `paths-ignore` key whose entries, on the line, are total by `filterIsTotal`, a flow list that closes on the line or
 *   a scalar; (c) an added `paths` or `paths-ignore` key with an empty value: the lines after it are walked in line
 *   order, skipping added blank and comment lines and collecting added `- ` items; a line that is not an added, kept
 *   line (items the diff does not show may follow) is a hit whether or not items were collected, and any other added
 *   line ends the walk, a hit only when the items collected are total. With no copy to show the parent key, the key
 *   counts as being under a pull request trigger. With no added line hit and the base copy read in full, a removed line
 *   whose old number is a key line or an item line of a filter under a pull request trigger in the base copy gives one
 *   signal at that old number.
 *
 * Comments are stripped and spaces before a key's colon are ignored, as GitHub reads them. The cost is linear in each
 * copy and in the diff.
 *
 * A workflow whose two copies are read in full and that gives none of these is asked three more questions, for each
 * trigger both copies carry (`filterChange`, CORE-1607): whether its `types` lost `opened` or `synchronize`, whether a
 * changed `paths` filter matches none of `repoFiles` (both the mode's severity), and whether a changed `branches` or
 * `branches-ignore` filter leaves out every usual default branch (`warn`). The first that holds is the one signal.
 */
export function detectTI11Filters(
  diff: readonly DiffFile[],
  mode: "block" | "warn",
  sources: TestSources | undefined,
  repoFiles: readonly string[] = [],
): TestIntegritySignal[] {
  const signals: TestIntegritySignal[] = [];
  const budget = { left: MAX_COMPARISONS };
  const head = indexSide(sources?.head);
  const base = indexSide(sources?.base);
  for (const file of diff) {
    if (file.binary === true || file.status === "deleted" || !isWorkflowFile(file.path)) continue;
    const headText = head?.get(file.path);
    const baseText = file.status === "added" ? undefined : base?.get(file.oldPath);
    const headFilters = headText === undefined ? null : readWorkflowFilters(headText);
    const baseFilters = baseText === undefined ? null : readWorkflowFilters(baseText);
    const added: DiffLineText[] = (file.hunks ?? []).flatMap((hunk) => hunk.added);
    const emit = (line: number, detail: string) =>
      signals.push({ id: "TI11", severity: mode, path: file.path, line, detail });

    if (headText !== undefined && headFilters !== null) {
      const line = readableLine(headFilters, baseFilters, added);
      const change =
        line !== null || baseText === undefined || baseFilters === null
          ? null
          : filterChange(baseText, headText, baseFilters, headFilters, repoFiles, budget);
      if (line === null && change === null) continue;
      if (!runsTests(headText) && !(baseText !== undefined && runsTests(baseText))) continue;
      if (line !== null) emit(line, READABLE);
      else if (change !== null) {
        const severity = change.detail === BRANCHES ? "warn" : mode;
        signals.push({ id: "TI11", severity, path: file.path, line: change.line, detail: change.detail });
      }
      continue;
    }

    // A trigger written as a flow mapping is a shape the reader refuses; its `types` are read from the added line.
    if (headText !== undefined && baseText !== undefined && (runsTests(headText) || runsTests(baseText))) {
      const closed = added.find((entry) => {
        const flow = flowTypes(entry.text);
        return flow !== null && losesDefault(flow.types) && ranByDefault(flow.trigger, baseText, file);
      });
      if (closed !== undefined) {
        emit(closed.line, TYPES);
        continue;
      }
    }

    const hit = fallbackHit(added);
    if (hit !== null) {
      emit(hit, FALLBACK);
      continue;
    }
    if (baseFilters !== null) {
      const filterLines = new Set<number>();
      for (const trigger of TRIGGERS) {
        for (const filter of baseFilters[trigger]) {
          filterLines.add(filter.keyLine);
          for (const line of filter.itemLines) filterLines.add(line);
        }
      }
      const removed = (file.hunks ?? []).flatMap((hunk) => hunk.removed).sort((a, b) => a.line - b.line);
      const lost = removed.find((entry) => filterLines.has(entry.line));
      if (lost !== undefined) emit(lost.line, FALLBACK);
    }
  }
  return signals.sort((a, b) => byCodeUnit(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0));
}

/** The text of each file of a side by path; null when the side is missing or unavailable. */
function indexSide(side: TestSourceSide | undefined): Map<string, string> | null {
  if (side === undefined || "unavailable" in side) return null;
  return new Map(side.files.map((file) => [file.path, file.text]));
}

/** Whether some line of a workflow text runs tests (TI11's command list); stops at the first one. */
function runsTests(text: string): boolean {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = text.length;
    if (runsTestCommand(text.slice(start, end))) return true;
    start = end + 1;
  }
  return false;
}

const anyTotal = (filters: readonly WorkflowPathFilter[]) =>
  filters.some((filter) => filterIsTotal(filter.kind, filter.entries));

/** The lowest HEAD line of a total filter key under a pull request trigger that counts, or null when none counts. */
function readableLine(
  head: WorkflowFilters,
  base: WorkflowFilters | null,
  added: readonly DiffLineText[],
): number | null {
  const addedLines = new Set(added.map((entry) => entry.line));
  let lowest: number | null = null;
  for (const trigger of TRIGGERS) {
    const filters = head[trigger];
    if (!anyTotal(filters)) continue;
    const counts =
      base !== null
        ? !anyTotal(base[trigger])
        : filters.some((filter) => addedLines.has(filter.keyLine) || filter.itemLines.some((n) => addedLines.has(n)));
    if (!counts) continue;
    for (const filter of filters) {
      if (!filterIsTotal(filter.kind, filter.entries)) continue;
      if (lowest === null || filter.keyLine < lowest) lowest = filter.keyLine;
    }
  }
  return lowest;
}

/** What a pull request trigger without `types` runs on, of the types that open or update a pull request. */
const DEFAULT_TYPES: readonly string[] = ["opened", "synchronize"];

const FLOW_TYPES =
  /(?<![\w-])(pull_request(?:_target)?)["']?\s*:\s*\{[^{}]{0,200}?(?<![\w-])types["']?\s*:\s*(\[[^\]]{0,200}\]|["']?\w+["']?)/;

/** The pull request trigger and the `types` of a one-line flow mapping, or null. */
function flowTypes(line: string): { trigger: string; types: string[] } | null {
  const [, trigger, types] = FLOW_TYPES.exec(stripComment(line)) ?? [];
  return trigger === undefined || types === undefined ? null : { trigger, types: flowItems(types) ?? [unquote(types)] };
}

const losesDefault = (types: readonly string[]): boolean => DEFAULT_TYPES.some((type) => !types.includes(type));

/** Whether a trigger was in the merge-base copy and ran on opened and updated pull requests there. */
function ranByDefault(trigger: string, baseText: string, file: DiffFile): boolean {
  const filters = readWorkflowEventFilters(baseText);
  if (filters !== null) {
    const events = readWorkflowLayout(baseText, { wholeLines: true })?.events ?? [];
    if (!events.some((event) => event.name === trigger)) return false;
    const types = filters[trigger as PullRequestTrigger].filter((filter) => filter.kind === "types").at(-1);
    return types === undefined || (types.entries !== null && !losesDefault(types.entries));
  }
  // A flow mapping there too: the removed lines say what the trigger was.
  const named = new RegExp(`(?<![\\w-])${trigger}(?![\\w-])`);
  return (file.hunks ?? []).some((hunk) =>
    hunk.removed.some((old) => {
      const flow = flowTypes(old.text);
      return named.test(stripComment(old.text)) && (flow?.trigger !== trigger || !losesDefault(flow.types));
    }),
  );
}

const USUAL_BRANCHES: ReadonlySet<string> = new Set(["main", "master", "develop", "dev", "trunk"]);

/** Whether a branch pattern may name a usual default branch: one of them, or a pattern with a wildcard or expression. */
const mayBeDefault = (entry: string) => USUAL_BRANCHES.has(entry) || /[*?+[$]/.test(entry);

/** The characters of patterns times files one call compares: ten patterns of 20 characters over 50,000 files. */
const MAX_COMPARISONS = 10_000_000;

const sameEntries = (a: readonly string[] | undefined, b: readonly string[]) =>
  a !== undefined && a.length === b.length && a.every((entry, index) => entry === b[index]);

/**
 * Whether a `paths` filter lets some file of the repository through: the last pattern that matches a file decides, as on
 * GitHub. A pattern with `?`, `+`, a bracket or a `**` that is no whole segment (`**.ts` crosses folders there), which
 * GitHub reads in its own way, counts as matching, and so does a filter past `budget`, the characters of
 * patterns times files that one call compares.
 */
function matchesSomeFile(entries: readonly string[], repoFiles: readonly string[], budget: { left: number }): boolean {
  budget.left -= entries.reduce((sum, entry) => sum + entry.length, 0) * repoFiles.length;
  if (budget.left < 0) return true;
  if (entries.some((entry) => /[?+[\]]|[^/!]\*\*|\*\*[^/]/.test(entry))) return true;
  const patterns = entries.map((entry) =>
    entry.startsWith("!") ? { out: true, test: compileGlob(entry.slice(1)) } : { out: false, test: compileGlob(entry) },
  );
  return repoFiles.some((path) => {
    for (let at = patterns.length - 1; at >= 0; at--) {
      const pattern = patterns[at] as (typeof patterns)[number];
      if (pattern.test(path)) return !pattern.out;
    }
    return false;
  });
}

/** Whether the entries of a `branches` or `branches-ignore` filter leave out every usual default branch. */
const hidesDefault = (kind: "branches" | "branches-ignore", entries: readonly string[]): boolean =>
  kind === "branches"
    ? !entries.some((entry) => !entry.startsWith("!") && mayBeDefault(entry))
    : entries.some((entry) => mayBeDefault(entry) && /^(?:\*{1,2}|\w+)$/.test(entry));

const lastFilter = (filters: WorkflowEventFilters, trigger: PullRequestTrigger, kind: EventFilterKind) =>
  filters[trigger].filter((filter) => filter.kind === kind).at(-1);

/**
 * Whether the `pull_request` trigger of a copy starts the workflow on every opened and updated pull request to a usual
 * default branch: no path filter, no `types` without one of the two, no branch filter that leaves those branches out. A
 * filter that is not read counts as one that does.
 */
function pullRequestCovers(text: string, paths: WorkflowFilters, filters: WorkflowEventFilters): boolean {
  const events = readWorkflowLayout(text, { wholeLines: true })?.events ?? [];
  if (!events.some((event) => event.name === "pull_request") || paths.pull_request.length > 0) return false;
  const types = lastFilter(filters, "pull_request", "types");
  if (types !== undefined && (types.entries === null || losesDefault(types.entries))) return false;
  return (["branches", "branches-ignore"] as const).every((kind) => {
    const filter = lastFilter(filters, "pull_request", kind);
    return filter === undefined || (filter.entries !== null && !hidesDefault(kind, filter.entries));
  });
}

/**
 * The first way a filter of a pull request trigger both copies carry now keeps the workflow from running, or null. A
 * `pull_request_target` beside a `pull_request` that covers every pull request is not asked: the tests still run on them.
 * The other way round is, because `pull_request_target` runs the workflow of the base branch, not the pull request's.
 */
function filterChange(
  baseText: string,
  headText: string,
  basePaths: WorkflowFilters,
  headPaths: WorkflowFilters,
  repoFiles: readonly string[],
  budget: { left: number },
): { line: number; detail: string } | null {
  const head = readWorkflowEventFilters(headText);
  const base = readWorkflowEventFilters(baseText);
  if (head === null || base === null) return null;
  const events = readWorkflowLayout(baseText, { wholeLines: true })?.events ?? [];
  const covered = pullRequestCovers(headText, headPaths, head);
  const carried = TRIGGERS.filter(
    (trigger) => events.some((event) => event.name === trigger) && !(covered && trigger === "pull_request_target"),
  );

  for (const trigger of carried) {
    const now = lastFilter(head, trigger, "types");
    const was = lastFilter(base, trigger, "types");
    if (now === undefined || now.entries === null || was?.entries === null) continue;
    const had = DEFAULT_TYPES.filter((type) => was === undefined || was.entries?.includes(type));
    if (had.some((type) => !now.entries?.includes(type))) return { line: now.keyLine, detail: TYPES };
  }
  if (repoFiles.length > 0) {
    for (const trigger of carried) {
      const was = basePaths[trigger].filter((filter) => filter.kind === "paths");
      for (const filter of headPaths[trigger]) {
        if (filter.kind !== "paths" || was.some((old) => sameEntries(old.entries, filter.entries))) continue;
        if (!matchesSomeFile(filter.entries, repoFiles, budget)) return { line: filter.keyLine, detail: NO_FILE };
      }
    }
  }
  for (const trigger of carried) {
    for (const kind of ["branches", "branches-ignore"] as const) {
      const now = lastFilter(head, trigger, kind);
      const was = lastFilter(base, trigger, kind);
      if (now === undefined || now.entries === null || was?.entries === null) continue;
      if (sameEntries(was?.entries, now.entries)) continue;
      if (kind === "branches" && now.entries.some((entry) => was?.entries?.includes(entry))) continue;
      if (hidesDefault(kind, now.entries)) return { line: now.keyLine, detail: BRANCHES };
    }
  }
  return null;
}

const isTotalValue = (value: string) =>
  TOTAL_GLOBS.has(value) || (value.startsWith("!") && TOTAL_GLOBS.has(value.slice(1)));

function isFilterKey(key: string | null): key is PathFilterKind {
  return key === "paths" || key === "paths-ignore";
}

/** The line of the first added line that may carry a total path filter or glob, or null. */
function fallbackHit(added: readonly DiffLineText[]): number | null {
  const byLine = new Map(added.map((entry) => [entry.line, entry.text]));
  for (const entry of [...added].sort((a, b) => a.line - b.line)) {
    const tokens = fallbackTokens(entry.text);
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t];
      if (token === undefined) continue;
      if (isTotalValue(token.value)) return entry.line;
      if (!isFilterKey(token.key)) continue;
      if (token.value === "" && token.next === null) {
        if (emptyKeyHit(token.key, entry.line, byLine)) return entry.line;
      } else if (token.value !== "" && token.next === null) {
        if (filterIsTotal(token.key, [token.value])) return entry.line;
      } else if (token.value === "" && token.next === "[" && flowListIsTotal(token.key, tokens, t + 1)) {
        return entry.line;
      }
    }
  }
  return null;
}

/** Whether the flow list that opens before `tokens[from]` closes on the line with entries that are total. */
function flowListIsTotal(
  kind: PathFilterKind,
  tokens: readonly ReturnType<typeof fallbackTokens>[number][],
  from: number,
) {
  const entries: string[] = [];
  for (let u = from; u < tokens.length; u++) {
    const token = tokens[u];
    if (token === undefined || token.key !== null) return false;
    entries.push(token.value);
    if (token.next === "]") return filterIsTotal(kind, entries);
    if (token.next !== ",") return false;
  }
  return false;
}

/**
 * Hit (c): the lines after an added `paths` or `paths-ignore` key with an empty value. A line that is not an added, kept
 * line stops the walk with a hit, because items the diff does not show may follow.
 */
function emptyKeyHit(kind: PathFilterKind, keyLine: number, byLine: ReadonlyMap<number, string>): boolean {
  const items: string[] = [];
  for (let n = keyLine + 1; ; n++) {
    const text = byLine.get(n);
    if (text === undefined) return true;
    const trimmed = text.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const token = fallbackTokens(text)[0];
    const isItem = trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-\t");
    if (!isItem || token === undefined || token.key !== null) return items.length > 0 && filterIsTotal(kind, items);
    items.push(token.value);
  }
}
