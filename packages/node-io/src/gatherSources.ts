import {
  type AgentConfigSources,
  agentConfigSecretPaths,
  agentInstructionPaths,
  byCodeUnit,
  type CheckInput,
  consistencySeverity,
  DEPENDENCY_BESIDE_LIMITS,
  DEPENDENCY_SOURCE_LIMITS,
  type DependencySettingsLayers,
  type DiffFile,
  type DiffLinkMode,
  diffHasJsTsTestFile,
  gitDiffArgs,
  isUnsafeTestSourcePath,
  LINK_TARGET_LIMITS,
  mergeWorkflowSources,
  type PolicyFileBase,
  type PolicySettingsSources,
  type PythonSourceFile,
  type PythonTestIndex,
  parseLsTreeLinks,
  parseLsTreeSizes,
  parseLsTreeSymlinks,
  policySettingsPaths,
  pythonNotFoundStopsComparison,
  pythonTestSourceFiles,
  type ResolvedPolicy,
  readBinaryTextChunks,
  readWholeTextChunks,
  resolveDependencySettings,
  resolveTestIntegrityMode,
  SOURCE_COPY_LIMITS,
  type StaleInstructionSources,
  scanAgentSetup,
  selectBinaryInjectionPaths,
  selectDependencyPaths,
  selectNonTextBinaryPaths,
  selectPythonSourcePaths,
  selectRenamedTextPaths,
  selectSelfModificationPaths,
  selectSourceCopyPaths,
  selectSubjectSourcePaths,
  selectTodoSourcePaths,
  selectWorkflowReadPaths,
  type TestIntegrityModeSettings,
  type TestSources,
  unavailableTestSources,
} from "@pharn-guard/core";
import { readAgentConfigSources, readPolicySettingsSources } from "./agentConfigSources.js";
import { readConfigFileAt } from "./configFile.js";
import { firstLine, OBJECT_ID } from "./gitBlobs.js";
import { readLockfileLinks } from "./lockfileLinks.js";
import { readPolicyFileAt } from "./policyFile.js";
import { defaultPythonIndexer, indexPythonSources, type PythonIndexer } from "./pythonSources.js";
import { readRequirementIncludes } from "./requirementIncludes.js";
import { diffEnds, type RunRevisions } from "./revisions.js";
import { readStaleInstructionSources } from "./staleInstructions.js";
import { readTestSources } from "./testSources.js";

/** The git calls `gatherSources` makes, and the Python test index it runs. */
export interface GatherSourcesDeps {
  /** Runs git with args; resolves stdout, rejects with stderr on failure. */
  git(args: string[]): Promise<string>;
  /** Runs git with `input` on its stdin and resolves its stdout as bytes. */
  gitBatch(args: string[], input: string): Promise<Uint8Array>;
  /** Runs git with args and gives its stdout as it arrives. Absent: the text of renamed files is not read. */
  gitStream?: ((args: string[]) => AsyncIterable<string>) | undefined;
  /**
   * Indexes `.py` test files and, as a second argument only when a changed Python source file was read, those files.
   * Absent: `indexPythonTests`, which runs the interpreter found on PATH.
   */
  indexPython?: PythonIndexer | undefined;
}

/**
 * Whether the checkout's HEAD is the head under review: `head` when it is (the CLI always; the Action whenever the base
 * resolved in the checkout or there is no base); `unknown` when it may not be (the Action with a compare-API diff, a
 * failed compare, or a `pull_request_target` checkout of the base); `pr-number` when it is not (the Action's PR-number
 * mode). Only `head` lets the committed files at HEAD be read.
 */
export type HeadCheckout = "head" | "unknown" | "pr-number";

export interface GatherSourcesOptions {
  diff: CheckInput["diff"];
  /**
   * The run's base (the revision a parsed diff was taken against in local git) and HEAD, resolved once for every reader;
   * undefined when the diff did not come from local git.
   */
  revisions: RunRevisions | undefined;
  checkout: HeadCheckout;
  repoFiles: readonly string[];
  testIntegrityMode: TestIntegrityModeSettings | undefined;
  dependencySettings: DependencySettingsLayers | undefined;
  policy: ResolvedPolicy | undefined;
  /** The caller's normal log channel (CLI stderr, Action `info`): one line each, never the text of a file. */
  log(line: string): void;
  /** The caller's warning channel (CLI stderr, Action `warning`). */
  warn(line: string): void;
}

/** The optional `CheckInput` fields read from the repository: absent means not gathered. */
export interface GatheredSources {
  repoFileBytes?: Map<string, number>;
  repoLinks?: Map<string, DiffLinkMode>;
  repoLinkTargets?: Map<string, string>;
  testSources?: TestSources;
  subjectSources?: TestSources;
  sourceCopies?: TestSources;
  pythonTestIndex?: PythonTestIndex;
  agentConfigSources?: AgentConfigSources;
  agentInstructionSources?: AgentConfigSources;
  policySettingsSources?: PolicySettingsSources;
  selfModificationSources?: TestSources;
  staleInstructionSources?: StaleInstructionSources;
  dependencySources?: TestSources;
  baseGitattributes?: string;
  baseTsconfig?: string;
  renamedText?: DiffFile[];
  binaryText?: DiffFile[];
  binaryTextUnread?: string[];
  binaryTextUnreadAtMostWarn?: string[];
}

/**
 * The optional `CheckInput` fields that come from the repository, the diff and the settings, decided once for the CLI
 * and the Action (CORE-136). Every read is of committed git objects (or `git ls-tree` of HEAD), never the working tree,
 * and nothing read is logged: a log line names a reason, never file text. Each field is gathered only when the check
 * that reads it can run:
 *
 * - `repoFileBytes` (empty agent setup files): `git ls-tree` of HEAD, unless HEAD is not the head (PR-number mode).
 * - `repoLinkTargets` (the same scan): the targets of those links that the change does not touch, only when it puts a link
 *   somewhere itself.
 * - `repoLinks` (the prompt-injection scan): the symbolic links and submodules of the same `git ls-tree`, by mode; absent
 *   when there is none.
 * - `testSources` and `pythonTestIndex` (test integrity): unless the mode is off; read at the base and at HEAD from a
 *   local diff only, otherwise an unavailable marker that says why. The changed workflow files are read too, for TI11's
 *   path-filter rule, in a read of their own with a budget of their own, and merged into the test sources. That read also
 *   takes the root `package.json` at HEAD when it selects a workflow, for TI11's in-place rule. When a Python test file
 *   is indexed, the changed Python source files (not test files) are read at HEAD in a read of their own too, and indexed
 *   in the same interpreter run, for TI12's lookup of the patched definition.
 * - `subjectSources` (TI02's subject-gone rule): unless the mode is off, the JS/TS source modules the change modifies
 *   beside a JS/TS test file it removes a line of (`selectSubjectSourcePaths`), read at the base and at HEAD from a local
 *   diff only, in a read of their own with a budget of their own; absent otherwise, which softens nothing.
 * - `sourceCopies` (TI13, CORE-426): unless the mode is off, the JS/TS and Python source files the change adds, modifies or
 *   renames (`selectSourceCopyPaths`), read at the base and at HEAD from a local diff only, in a read of their own with
 *   the test files' caps; absent otherwise, and TI13 then reads the kept diff lines.
 * - `agentConfigSources` (secret scan A7), `agentInstructionSources` (P07, under a policy with P07 in effect) and
 *   `policySettingsSources` (P02 to P06, under an app or file policy): read at HEAD when the checkout is the head,
 *   whether or not there is a diff; otherwise an unavailable marker.
 * - `selfModificationSources` (P13, under an app or file policy) and `dependencySources` (A13, unless the mode is
 *   `never`): read at the base and at HEAD from a local diff only; empty when the diff touches none of their files.
 * - `staleInstructionSources` (SI01 to SI03; the instruction files and, for their command hooks, the agent settings
 *   files): only with a local diff.
 * - `baseGitattributes` (the `linguist-vendored` exemption of the test-integrity signals): the root `.gitattributes` at
 *   the merge base, read from committed objects (never HEAD or the working tree) unless the mode is off or the diff did
 *   not come from local git, and not when the tracked files hold no root `.gitattributes` and the diff does not touch
 *   one; absent when the file is not there or could not be read.
 * - `baseTsconfig` (the `tsconfig.json` `paths` aliases and `baseUrl` of TI12 and the tests-exercise check): the root `tsconfig.json`
 *   at the merge base, read from committed objects (never HEAD or the working tree) unless the mode is off, the diff did not come from local
 *   git, the diff has no JS/TS test file, or the tracked files hold no root `tsconfig.json` and the diff does not touch
 *   one; absent when the file is not there or could not be read.
 * - `renamedText` (the prompt-injection scan): the files the change renames to a path the scan guards
 *   (`selectRenamedTextPaths`), from a second `git diff` of the same two commits without rename detection, in every mode;
 *   only with a local diff that has one. Absent when that diff fails: the scan then fails closed.
 *
 * The changed test files SC02 reads when there are no `testSources` are not read here: `gatherSpecTestSources` reads them
 * once the task contract is known.
 *
 * The `file:` policy's merge-base copy is not read here: `gatherPolicyFileBase` reads it before `applyPolicy`, which
 * unites it with the head copy for every key a file may set.
 */
export async function gatherSources(deps: GatherSourcesDeps, options: GatherSourcesOptions): Promise<GatheredSources> {
  const out: GatheredSources = {};
  const lsTree = options.checkout === "pr-number" ? null : await readHeadTree(deps, options.warn);
  const links = lsTree === null ? null : parseLsTreeLinks(lsTree);
  if (lsTree !== null) out.repoFileBytes = parseLsTreeSizes(lsTree);
  if (links !== null && links.size > 0) out.repoLinks = links;
  const repoLinkTargets = links === null ? undefined : await gatherLinkTargets(deps, options, links);
  if (repoLinkTargets !== undefined) out.repoLinkTargets = repoLinkTargets;

  const testSources = await gatherTestSources(deps, options);
  if (testSources !== undefined) {
    out.testSources = testSources;
    // The Python test files of the sources, indexed by one interpreter run; nothing runs for JS/TS-only changes. The
    // changed Python source files are read and indexed in the same run, and only when a Python test file is.
    const changedPython =
      pythonTestSourceFiles(testSources).length === 0 ? undefined : await gatherChangedPythonSources(deps, options);
    const pythonTestIndex = await indexPythonSources(
      testSources,
      changedPython ?? [],
      deps.indexPython ?? defaultPythonIndexer,
    );
    if (pythonTestIndex !== undefined) {
      out.pythonTestIndex = pythonTestIndex;
      if (!pythonTestIndex.available) {
        // With a modified .py test file and no interpreter, TI02 and TI05 did not run at all (an error in mode block).
        options.log(
          "parsed" in options.diff && pythonNotFoundStopsComparison(options.diff.parsed, pythonTestIndex)
            ? "pharn-guard: no Python interpreter was found (python-not-found), so TI02 and TI05 did not run"
            : `pharn-guard: the Python test index is unavailable (${pythonTestIndex.reason}), so .py test files are not compared, which fails the run in mode block`,
        );
      }
    }
  }
  const subjectSources = await gatherSubjectSources(deps, options);
  if (subjectSources !== undefined) out.subjectSources = subjectSources;
  const sourceCopies = await gatherSourceCopies(deps, options);
  if (sourceCopies !== undefined) out.sourceCopies = sourceCopies;
  const agentConfigSources = await gatherAgentConfigSources(deps, options);
  if (agentConfigSources !== undefined) out.agentConfigSources = agentConfigSources;
  const agentInstructionSources = await gatherAgentInstructionSources(deps, options);
  if (agentInstructionSources !== undefined) out.agentInstructionSources = agentInstructionSources;
  const policySettingsSources = await gatherPolicySettingsSources(deps, options, lsTree);
  if (policySettingsSources !== undefined) out.policySettingsSources = policySettingsSources;
  const selfModificationSources = await gatherSelfModificationSources(deps, options);
  if (selfModificationSources !== undefined) out.selfModificationSources = selfModificationSources;
  const staleInstructionSources = await gatherStaleInstructionSources(deps, options);
  if (staleInstructionSources !== undefined) out.staleInstructionSources = staleInstructionSources;
  const dependencySources = await gatherDependencySources(deps, options, links);
  if (dependencySources !== undefined) out.dependencySources = dependencySources;
  const baseGitattributes = await gatherBaseGitattributes(deps, options);
  if (baseGitattributes !== undefined) out.baseGitattributes = baseGitattributes;
  const baseTsconfig = await gatherBaseTsconfig(deps, options);
  if (baseTsconfig !== undefined) out.baseTsconfig = baseTsconfig;
  const renamedText = await gatherRenamedText(deps, options);
  if (renamedText !== undefined) out.renamedText = renamedText;
  const binary = await gatherBinaryText(deps, options);
  if (binary.text !== undefined) out.binaryText = binary.text;
  if (binary.unread !== undefined) out.binaryTextUnread = binary.unread;
  if (binary.unreadAtMostWarn !== undefined) out.binaryTextUnreadAtMostWarn = binary.unreadAtMostWarn;
  return out;
}

/** What `gatherBinaryText` gives `check()`: the text it read, and the paths it could not read. */
interface BinaryTextSources {
  text?: DiffFile[];
  unread?: string[];
  unreadAtMostWarn?: string[];
}

/** How many bytes git reads to tell a binary file by its content (`FIRST_FEW_BYTES` in git's xdiff-interface.c). */
const GIT_BINARY_SNIFF_BYTES = 8000;

/**
 * A blob's text for the binary-marked read, or null when git would show it as binary with no attribute: a NUL byte in
 * its first 8,000 bytes, git's own test. A NUL byte further in, or text that is not valid UTF-8, does not stop the
 * read (the diff is decoded with replacement characters), so a byte a pull request plants cannot hide the characters
 * around it from the scan (CORE-1347). Only its verification needs it: the text itself comes from `git diff --text`.
 */
function gitTextOrNull(bytes: Uint8Array): string | null {
  return bytes.subarray(0, GIT_BINARY_SNIFF_BYTES).includes(0) ? null : "";
}

/** Drop reasons a pull request can cause by adding or padding other files: a shared budget, not the file itself. */
const BUDGET_DROP_REASONS: ReadonlySet<string> = new Set(["over-file-cap", "over-total-cap"]);

/**
 * The added text of non-Markdown files that an attribute marked binary in the diff, for the prompt-injection scan
 * (CORE-1347). Reads HEAD blobs first through `readTestSources` (bounded by `TEST_SOURCE_LIMITS`) so real binary files
 * (a NUL byte where git looks for one) are dropped before `git diff --text` runs. A file with a known non-text extension
 * (`selectNonTextBinaryPaths`) is read, in a plan and budget of its own, only when an attribute at `HEAD` marks it or
 * the path it was renamed from and the merge base's attributes do not mark it; one whose path cannot be given to git
 * safely is always named. `text` is undefined when none is selected or read, or git failed. `unread` names, in code-unit
 * order, every selected path whose text was not read for another reason than being binary by content (a cap, an unsafe
 * path, an unreadable side, a failed or silent `git diff --text`, or a diff that did not come from local git), so the
 * scan names it instead of passing it unseen; undefined when there is none. `unreadAtMostWarn` holds the ones the scan
 * names at most as a warning: those the merge base's own attributes already mark binary (`markedBinaryAt`) and that
 * were not pushed out of the read by its shared file or byte budget, and all of them when the diff did not come from
 * local git (a compare-API diff, where a real binary file cannot be told apart). An attribute the pull request adds,
 * or files it adds to pad the read, never lower the severity.
 */
async function gatherBinaryText(deps: GatherSourcesDeps, options: GatherSourcesOptions): Promise<BinaryTextSources> {
  const { diff, revisions } = options;
  if (!("parsed" in diff)) return {};
  const textual = selectBinaryInjectionPaths(diff.parsed);
  const nonText = selectNonTextBinaryPaths(diff.parsed);
  if (textual.length === 0 && nonText.length === 0) return {};
  if (revisions === undefined || deps.gitStream === undefined) {
    return textual.length === 0 ? {} : { unread: textual, unreadAtMostWarn: textual };
  }
  const resolved = await revisions.resolve();
  const commits = "unresolved" in resolved ? undefined : resolved;
  // A file with a known non-text extension is read only when the pull request's own attributes hid it: an attribute at
  // HEAD marks it, or the path it was renamed from, and the merge base's attributes do not mark it. Any other such file
  // is the image, archive or document its name says, as on a run without this read. When git cannot read the attributes
  // (before 2.40), every such file the merge base does not mark is judged by its committed copy instead, so an old git
  // does not let an attribute hide one. One whose path, or the path it was renamed from, cannot be given to git safely is
  // named.
  const oldPathOf = new Map(diff.parsed.map((file) => [file.path, file.oldPath]));
  const unsafeNonText = nonText.filter((path) => {
    const old = oldPathOf.get(path);
    return isUnsafeTestSourcePath(path) || (old !== undefined && old !== path && isUnsafeTestSourcePath(old));
  });
  const safeNonText = nonText.filter((path) => !unsafeNonText.includes(path));
  const nonTextRead: string[] = [];
  let attributesKnown = true;
  if (safeNonText.length > 0 && commits !== undefined) {
    const olds = safeNonText.flatMap((path) => {
      const old = oldPathOf.get(path);
      return old === undefined || old === path ? [] : [old];
    });
    const [atHead, atBase] = await Promise.all([
      markedBinaryAt(deps, options, commits.head, [...safeNonText, ...olds]),
      markedBinaryAt(deps, options, commits.mergeBase, safeNonText),
    ]);
    const head = atHead === null ? null : new Set(atHead);
    const base = new Set(atBase ?? []);
    attributesKnown = head !== null;
    for (const path of safeNonText) {
      if (base.has(path)) continue;
      const old = oldPathOf.get(path);
      const marked = head === null || head.has(path) || (old !== undefined && old !== path && head.has(old));
      if (marked) nonTextRead.push(path);
    }
  }
  if (textual.length === 0 && nonTextRead.length === 0 && unsafeNonText.length === 0) return {};
  const budgetDropped = new Set<string>();
  const unreadOf = async (paths: Iterable<string>): Promise<Pick<BinaryTextSources, "unread" | "unreadAtMostWarn">> => {
    const sorted = [...new Set([...paths, ...unsafeNonText])].sort(byCodeUnit);
    if (sorted.length === 0) return {};
    const candidates = sorted.filter((path) => !budgetDropped.has(path));
    const marked =
      commits === undefined || candidates.length === 0
        ? []
        : ((await markedBinaryAt(deps, options, commits.mergeBase, candidates)) ?? []);
    return { unread: sorted, ...(marked.length === 0 ? {} : { unreadAtMostWarn: marked }) };
  };
  const selected = [...textual, ...nonTextRead];
  if (selected.length === 0) return unreadOf([]);
  // The non-text files get a read plan and budget of their own (`beside`), so they cannot push a text file out.
  const sources = await readTestSources(deps, {
    revisions,
    diff: diff.parsed,
    select: () => ({ base: [], head: textual, beside: nonTextRead }),
    decode: gitTextOrNull,
  });
  if ("unavailable" in sources.head) return unreadOf(attributesKnown ? selected : textual);
  for (const drop of sources.head.dropped) if (BUDGET_DROP_REASONS.has(drop.reason)) budgetDropped.add(drop.path);
  const verified = new Set(sources.head.files.map((file) => file.path));
  const binary = new Set(sources.head.dropped.filter((drop) => drop.reason === "binary").map((drop) => drop.path));
  // A non-text file too large to read is binary when the first 8,000 bytes of its committed copy hold a NUL byte, as git
  // would judge it with no attribute: a real image is then left alone. With unknown attributes, one past the read's
  // budget is left alone too, since nothing says an attribute hid it.
  const nonTextSet = new Set(nonTextRead);
  let sniffed = 0;
  for (const drop of sources.head.dropped) {
    if (!nonTextSet.has(drop.path) || binary.has(drop.path)) continue;
    if (drop.reason === "too-large" && commits !== undefined && sniffed < MAX_NON_TEXT_SNIFFS) {
      sniffed++;
      if ((await headCopyStartsBinary(deps, commits.head, drop.path)) === true) binary.add(drop.path);
    } else if (!attributesKnown && BUDGET_DROP_REASONS.has(drop.reason)) {
      binary.add(drop.path);
    }
  }
  const notVerified = selected.filter((path) => !verified.has(path) && !binary.has(path));
  const diffPaths = new Set<string>();
  for (const file of diff.parsed) {
    if (file.status === "deleted" || !verified.has(file.path)) continue;
    diffPaths.add(file.path);
    if (file.status === "renamed" && !isUnsafeTestSourcePath(file.oldPath)) diffPaths.add(file.oldPath);
  }
  if (diffPaths.size === 0) return unreadOf([...notVerified, ...verified]);
  const ends = await diffEnds(revisions);
  try {
    const text = await readBinaryTextChunks(
      deps.gitStream(gitDiffArgs(ends.base, ends.head, { text: true, paths: [...diffPaths].sort(byCodeUnit) })),
      verified,
    );
    const shown = new Set(
      text.filter((file) => file.binary !== true && file.addedText !== undefined).map((file) => file.path),
    );
    return {
      ...(text.length === 0 ? {} : { text }),
      ...(await unreadOf([...notVerified, ...[...verified].filter((path) => !shown.has(path))])),
    };
  } catch (err) {
    options.warn(`pharn-guard: could not read the text of binary-marked text files: ${firstLine(err)}`);
    return unreadOf([...notVerified, ...verified]);
  }
}

/** The most non-text files too large to read whose first bytes `gatherBinaryText` checks for a NUL byte, one git call each. */
const MAX_NON_TEXT_SNIFFS = 32;

/**
 * Whether the committed copy of `path` at `head` holds a NUL byte in its first 8,000 bytes (git's own test for binary
 * content), read with one `git cat-file --batch`; null when it could not be read (git failed, or the blob is past the
 * batch reader's buffer), and the caller then names the file.
 */
async function headCopyStartsBinary(deps: GatherSourcesDeps, head: string, path: string): Promise<boolean | null> {
  try {
    const out = await deps.gitBatch(["cat-file", "--batch"], `${head}:${path}\n`);
    const end = out.indexOf(0x0a);
    if (end < 0) return null;
    const header = new TextDecoder().decode(out.subarray(0, end));
    if (!/^[0-9a-f]{40,64} blob \d+$/.test(header)) return null;
    return out.subarray(end + 1, end + 1 + GIT_BINARY_SNIFF_BYTES).includes(0);
  } catch {
    return null;
  }
}

/** The way from git's working directory up to the top of the repository (`../` per level), or null when unknown. */
async function topPrefix(deps: GatherSourcesDeps): Promise<string | null> {
  try {
    const cdup = (await deps.git(["rev-parse", "--show-cdup"])).replace(/\r?\n$/, "");
    return /^(?:\.\.\/)*$/.test(cdup) ? cdup : null;
  } catch {
    return null;
  }
}

/**
 * Which of `paths` (sorted) the committed attributes of `commit` mark binary (`-diff`, or the `binary` macro), asked of
 * `git check-attr --source=<commit>` so git applies its own rules, every `.gitattributes` of that tree included, and no
 * file of the checkout counts. Paths are given from the top of the repository, so a run from a subdirectory asks about
 * the same files. Null when git cannot answer, as git before 2.40 cannot: every caller then fails closed (no path is
 * lowered to a warning, and a file with a non-text extension is judged by its content).
 */
async function markedBinaryAt(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
  commit: string,
  paths: readonly string[],
): Promise<string[] | null> {
  const safe = paths.filter((path) => !isUnsafeTestSourcePath(path));
  if (safe.length === 0) return [];
  try {
    if (!OBJECT_ID.test(commit)) throw new Error("the commit is not a full object id");
    const prefix = await topPrefix(deps);
    if (prefix === null) throw new Error("the top of the repository could not be found");
    const out = await deps.gitBatch(
      ["check-attr", "-z", "--stdin", `--source=${commit}`, "diff"],
      safe.map((path) => `${prefix}${path}\0`).join(""),
    );
    const fields = new TextDecoder().decode(out).split("\0");
    const wanted = new Set(safe);
    const marked = new Set<string>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const given = fields[i] ?? "";
      const path = given.startsWith(prefix) ? given.slice(prefix.length) : given;
      if (fields[i + 1] === "diff" && fields[i + 2] === "unset" && wanted.has(path)) marked.add(path);
    }
    return [...marked].sort(byCodeUnit);
  } catch (err) {
    options.log(
      `pharn-guard: could not read the committed attributes (${firstLine(err)}): no unread binary-marked file is lowered to a warning, and every file with a non-text extension that the diff shows as binary is judged by its committed copy`,
    );
    return null;
  }
}

/**
 * The whole text of the files renamed to a path the prompt-injection scan guards; undefined when there is none, the diff
 * did not come from local git, or the second diff failed.
 */
async function gatherRenamedText(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<DiffFile[] | undefined> {
  const { diff, revisions } = options;
  if (!("parsed" in diff) || revisions === undefined || deps.gitStream === undefined) return undefined;
  const paths = selectRenamedTextPaths(diff.parsed);
  if (paths.size === 0) return undefined;
  const ends = await diffEnds(revisions);
  try {
    return await readWholeTextChunks(deps.gitStream(gitDiffArgs(ends.base, ends.head, { renames: false })), paths);
  } catch (err) {
    options.warn(`pharn-guard: could not read the text of renamed agent files: ${firstLine(err)}`);
    return undefined;
  }
}

/**
 * The Python source files (`.py`, not test files) the change adds, modifies or renames, at HEAD, for TI12's lookup of the
 * patched definition: committed objects, under the test files' caps but a read of their own, so no source byte counts
 * against the test files. Empty when none is selected (no git call) or when HEAD's side could not be read (TI12 then
 * reads their Python mocks without their definitions).
 */
async function gatherChangedPythonSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<PythonSourceFile[]> {
  const sources = await readChangedSources(deps, options, {
    select: selectPythonSourcePaths,
    what: "the changed Python source files",
    effect: "TI12 read their Python mocks without their definitions",
  });
  return "unavailable" in sources.head ? [] : sources.head.files;
}

/**
 * The root `.gitattributes` at the merge base, for the `linguist-vendored` exemption; undefined when the effective
 * test-integrity mode is off, the diff did not come from local git, or the file is absent or unreadable (no file is then
 * exempt). A change that adds or edits `.gitattributes` is never read, so it cannot exempt its own files.
 */
async function gatherBaseGitattributes(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<string | undefined> {
  if (resolveTestIntegrityMode(options.testIntegrityMode).mode === "off") return undefined;
  const { diff, revisions } = options;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || !("parsed" in diff)) return undefined;
  // With a trustworthy list of the tracked files (not empty), a repository with no root `.gitattributes` at HEAD whose
  // change does not touch one has none at the merge base either: nothing to read, and no git call.
  const touched = diff.parsed.some((file) => file.path === ".gitattributes" || file.oldPath === ".gitattributes");
  if (options.repoFiles.length > 0 && !options.repoFiles.includes(".gitattributes") && !touched) return undefined;
  const copy = await readConfigFileAt(deps, { revisions, path: ".gitattributes" });
  if (copy.kind === "text") return copy.text;
  if (copy.kind === "unreadable") {
    options.log(
      "pharn-guard: could not read .gitattributes at the merge base, so no file is exempt as linguist-vendored",
    );
  }
  return undefined;
}

/**
 * The root `tsconfig.json` at the merge base, for the `compilerOptions.paths` aliases and `baseUrl` of TI12 and the
 * tests-exercise check; undefined when the effective test-integrity mode is off, the diff did not come from local git, the diff has no
 * JS/TS test file, or the file is absent or unreadable (no path alias is then resolved). A change that adds or edits
 * `tsconfig.json` is never read, so it cannot steer either through its own config.
 */
async function gatherBaseTsconfig(deps: GatherSourcesDeps, options: GatherSourcesOptions): Promise<string | undefined> {
  if (resolveTestIntegrityMode(options.testIntegrityMode).mode === "off") return undefined;
  const { diff, revisions } = options;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || !("parsed" in diff)) return undefined;
  if (!diffHasJsTsTestFile(diff.parsed)) return undefined;
  const touched = diff.parsed.some((file) => file.path === "tsconfig.json" || file.oldPath === "tsconfig.json");
  if (options.repoFiles.length > 0 && !options.repoFiles.includes("tsconfig.json") && !touched) return undefined;
  const copy = await readConfigFileAt(deps, { revisions, path: "tsconfig.json" });
  if (copy.kind === "text") return copy.text;
  if (copy.kind === "unreadable") {
    options.log("pharn-guard: could not read tsconfig.json at the merge base, so no path alias is resolved");
  }
  return undefined;
}

/**
 * True only when git says HEAD has no commit the base lacks: the merge base of the base and HEAD is HEAD itself, so
 * the base is HEAD or a descendant of it. Asked with `rev-parse` and `merge-base` (the run's revisions), which the
 * shared git runner allows (it refuses `rev-list`). Only two printed commit ids that are equal count; any other
 * answer, or a failed call, is unknown and false: the diff is then used as it is.
 */
export async function headIsInBase(revisions: RunRevisions): Promise<boolean> {
  const resolved = await revisions.resolve();
  return !("unresolved" in resolved) && resolved.mergeBase === resolved.head;
}

/**
 * The raw `git ls-tree` of HEAD, for the file sizes (an empty agent setup file) and the tracked symbolic links (policy
 * settings); null, with one warning, when git fails. Optional: without it the check still runs.
 */
async function readHeadTree(
  deps: Pick<GatherSourcesDeps, "git">,
  warn: (line: string) => void,
): Promise<string | null> {
  try {
    return await deps.git(["ls-tree", "-r", "-l", "-z", "--full-tree", "HEAD"]);
  } catch (err) {
    warn(`pharn-guard: git ls-tree failed, so empty agent setup files are not reported: ${firstLine(err)}`);
    return null;
  }
}

/**
 * The targets of the tracked symbolic links the change does not touch, for the prompt-injection scan, read from committed
 * objects only when the change puts a link somewhere; undefined when it does not, or when git failed.
 */
async function gatherLinkTargets(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
  links: ReadonlyMap<string, DiffLinkMode>,
): Promise<Map<string, string> | undefined> {
  const { diff, revisions } = options;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || !("parsed" in diff)) return undefined;
  const isLink = (path: string) => links.get(path) === "symlink";
  const changed = new Set(diff.parsed.filter((file) => file.status !== "deleted").map((file) => file.path));
  if (![...changed].some(isLink)) return undefined;
  const head = [...links.keys()].filter((path) => isLink(path) && !changed.has(path)).sort(byCodeUnit);
  if (head.length === 0) return undefined;
  const { head: read } = await readTestSources(deps, {
    revisions,
    diff: [],
    select: () => ({ base: [], head }),
    limits: LINK_TARGET_LIMITS,
    decode: (bytes) => Buffer.from(bytes).toString("utf8"),
  });
  return "unavailable" in read ? undefined : new Map(read.files.map((file) => [file.path, file.text]));
}

/** Why the files of the change cannot be read at the base and at HEAD, or null when they can. */
function baseAndHeadUnread(options: Pick<GatherSourcesOptions, "diff" | "checkout" | "revisions">): string | null {
  if (options.checkout === "pr-number") return "pr-number mode: the diff came from the GitHub API";
  if ("text" in options.diff) return "the diff came from the GitHub compare API";
  if ("unavailable" in options.diff) return "the diff is unavailable";
  if (options.revisions === undefined) return "reading git objects is not available";
  return null;
}

/** Why the committed files at HEAD are not read (`what` names them), or null when the checkout is the head. */
function headUnread(options: GatherSourcesOptions, what: string): string | null {
  if (options.checkout === "head") return null;
  if (options.checkout === "pr-number") {
    return `pr-number mode: the checkout is not the pull request head, so its committed ${what} were not read`;
  }
  return "text" in options.diff
    ? "the diff came from the GitHub compare API, so the checkout may not be the pull request head"
    : "the diff is unavailable, so the checkout may not be the pull request head";
}

/** An app or file policy with a document: the policy whose settings rules (P02 to P06) and P13 can run. */
function policyDocumentInForce(policy: ResolvedPolicy | undefined): boolean {
  return policy !== undefined && (policy.source === "app" || policy.source === "file") && policy.document !== null;
}

const emptySources = (): TestSources => ({ base: { files: [], dropped: [] }, head: { files: [], dropped: [] } });

/**
 * The text of the test and test-config files the change touches, for the base-and-head signals; undefined when the
 * effective test-integrity mode is off (nothing is gathered).
 */
async function gatherTestSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<TestSources | undefined> {
  if (resolveTestIntegrityMode(options.testIntegrityMode).mode === "off") return undefined;
  const { diff, revisions } = options;
  const unread = baseAndHeadUnread(options);
  if (unread !== null || revisions === undefined || !("parsed" in diff)) {
    return unavailableTestSources(unread ?? "reading git objects is not available");
  }
  // `repoFiles` and the parsed diff are what `check()` reads, so core and node-io agree on the root coverage.py files.
  const sources = await readTestSources(deps, { revisions, diff: diff.parsed, repoFiles: options.repoFiles });
  if ("unavailable" in sources.base) {
    options.log(
      `pharn-guard: could not read the test and test-config files from git, so they are not compared: ${sources.base.unavailable}`,
    );
    return sources;
  }
  // The changed workflow files are read in a read of their own, with the same caps, so a change that touches many test
  // files cannot use up the budget of the workflow copies TI11 reads. TI11's rules (the path filters, the steps, the
  // triggers, the matrix and the gains) judge a workflow from these copies, at the merge base and at HEAD; one it cannot
  // read is judged from the diff lines. The root `package.json` at HEAD rides in this read when a workflow is selected,
  // for TI11's in-place rule (the scripts a respelled command names).
  const workflows = await readChangedSources(deps, options, {
    select: (files) => selectWorkflowReadPaths(files, options.repoFiles),
    what: "the changed workflow files",
    effect: "TI11 judged them from the diff alone",
  });
  return mergeWorkflowSources(sources, workflows);
}

/**
 * The text at HEAD of the JS/TS test files the change touches, for SC02 (which tests of the task contract are a `todo`).
 * Test-integrity mode `off` gathers no test sources, and it switches off the signals, not the contract's check. Undefined
 * when those sources are there, when no contract is in use, or when no such file changed.
 */
export async function gatherSpecTestSources(
  deps: GatherSourcesDeps,
  options: Pick<GatherSourcesOptions, "diff" | "revisions" | "checkout" | "log"> & {
    gathered: Pick<GatheredSources, "testSources">;
    taskContract: CheckInput["taskContract"];
  },
): Promise<TestSources | undefined> {
  const { gathered, taskContract } = options;
  if (gathered.testSources !== undefined || taskContract === undefined || taskContract.source === "none") {
    return undefined;
  }
  const sources = await readChangedSources(deps, options, {
    select: selectTodoSourcePaths,
    what: "the changed test files",
    effect: "SC02 cannot tell a todo test from one that passed",
  });
  return "unavailable" in sources.head || sources.head.files.length > 0 ? sources : undefined;
}

/**
 * The base and head text of the JavaScript and TypeScript source modules the change modifies beside a JS/TS test file it
 * removes a line of, for TI02's subject-gone rule (CORE-413), in a read of its own with the test sources' caps, so a
 * change that edits many modules never costs a test file its place. Undefined (no git call) when the effective
 * test-integrity mode is off, when the diff did not come from local git, or when nothing is selected: nothing is then
 * softened.
 */
async function gatherSubjectSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<TestSources | undefined> {
  if (resolveTestIntegrityMode(options.testIntegrityMode).mode === "off") return undefined;
  const { diff, revisions } = options;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || !("parsed" in diff)) return undefined;
  const selected = selectSubjectSourcePaths(diff.parsed);
  if (selected.base.length === 0 && selected.head.length === 0) return undefined;
  return readChangedSources(deps, options, {
    select: selectSubjectSourcePaths,
    what: "the source modules the change edits",
    effect: "TI02 did not soften a removed test whose export the change removes",
  });
}

/**
 * The base and head text of the JS/TS and Python source files the change adds, modifies or renames, for TI13 (CORE-426),
 * in a read of its own with its own caps, so a change that edits many source files never costs a test file its place.
 * Undefined (no git call, no log) when the effective test-integrity mode is off, when the diff did not come from local
 * git, when nothing is selected, or when the revisions do not resolve (the test sources' read has said so). When a git
 * step fails after they resolved it logs one line, which names TI13 and the git step and never file text; TI13 then
 * judges the files from their diff lines.
 */
async function gatherSourceCopies(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<TestSources | undefined> {
  if (resolveTestIntegrityMode(options.testIntegrityMode).mode === "off") return undefined;
  const { diff, revisions } = options;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || !("parsed" in diff)) return undefined;
  const selected = selectSourceCopyPaths(diff.parsed);
  if (selected.base.length === 0 && selected.head.length === 0) return undefined;
  if ("unresolved" in (await revisions.resolve())) return undefined;
  const sources = await readTestSources(deps, {
    revisions,
    diff: diff.parsed,
    select: selectSourceCopyPaths,
    limits: SOURCE_COPY_LIMITS,
  });
  if ("unavailable" in sources.base) {
    options.log(
      `pharn-guard: could not read the changed source files from git, so TI13 judged them from their diff lines: ${sources.base.unavailable}`,
    );
  }
  return sources;
}

/**
 * The committed text of the agent config files, for the secret scan (check A7); undefined when no tracked path is a
 * scannable agent config file (nothing is read, nothing is said).
 */
async function gatherAgentConfigSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<AgentConfigSources | undefined> {
  const paths = agentConfigSecretPaths(scanAgentSetup(options.repoFiles));
  if (paths.length === 0) return undefined;
  const unread = headUnread(options, "agent config files");
  if (unread !== null) return { unavailable: unread };
  const sources = await readAgentConfigSources(deps, paths);
  if ("unavailable" in sources) {
    options.log(
      `pharn-guard: could not read the agent config files from git, so they are not scanned for secrets: ${sources.unavailable}`,
    );
  }
  return sources;
}

/**
 * The committed text of the agent instruction files, for org-policy rule P07, in batch calls of their own so check A7
 * never sees Markdown; undefined without a policy with P07 in effect, or a directory with two instruction files.
 */
async function gatherAgentInstructionSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<AgentConfigSources | undefined> {
  if (options.policy === undefined || consistencySeverity(options.policy).severity === null) return undefined;
  const paths = agentInstructionPaths(scanAgentSetup(options.repoFiles));
  if (paths.length === 0) return undefined;
  const unread = headUnread(options, "agent instruction files");
  if (unread !== null) return { unavailable: unread };
  const sources = await readAgentConfigSources(deps, paths);
  if ("unavailable" in sources) {
    options.log(
      `pharn-guard: could not read the agent instruction files from git, so P07 did not compare them: ${sources.unavailable}`,
    );
  }
  return sources;
}

/**
 * The committed agent settings and MCP files for the org-policy rules P02 to P06 (E3 item 23); undefined without an app
 * or file policy with a document.
 */
async function gatherPolicySettingsSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
  lsTree: string | null,
): Promise<PolicySettingsSources | undefined> {
  const { policy } = options;
  if (policy === undefined || policy.document === null) return undefined;
  if (!policyDocumentInForce(policy)) return undefined;
  const unread = headUnread(options, "agent settings files");
  if (unread !== null) return { unavailable: unread };
  const paths = policySettingsPaths(options.repoFiles, policy.document);
  if (paths.length === 0) return { files: [], dropped: [] };
  const sources = await readPolicySettingsSources(deps, paths, lsTree === null ? null : parseLsTreeSymlinks(lsTree));
  if ("unavailable" in sources) {
    options.log(
      `pharn-guard: could not read the agent settings files from git, so they are not checked against the org policy: ${sources.unavailable}`,
    );
  }
  return sources;
}

/**
 * The base and head text of the agent settings, MCP, workflow and CODEOWNERS files the change touches, for org-policy
 * rule P13; undefined without an app or file policy with a document. Without a local diff the
 * sources are unavailable (P13 then fails closed). P13 also needs an agent pull request: the Action's facts, or the
 * CLI's `--agent-pr` declaration.
 */
async function gatherSelfModificationSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<TestSources | undefined> {
  if (!policyDocumentInForce(options.policy)) return undefined;
  return readChangedSources(deps, options, {
    select: selectSelfModificationPaths,
    what: "the agent settings, MCP, workflow and CODEOWNERS files",
    effect: "rule P13 could not compare them",
  });
}

/**
 * The base and head text of the manifests and lockfiles the change touches, for dependency safety (A13), with the
 * dependency caps, and the files that requirements files include (`readRequirementIncludes`); undefined when the
 * effective mode is `never`.
 */
async function gatherDependencySources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
  links: ReadonlyMap<string, DiffLinkMode> | null,
): Promise<TestSources | undefined> {
  if (resolveDependencySettings(options.dependencySettings).mode === "never") return undefined;
  const sources = await readChangedSources(deps, options, {
    select: (files) => selectDependencyPaths(files, options.repoFiles, (path) => links?.get(path) === "symlink"),
    what: "the manifests and lockfiles",
    effect: "dependency safety could not compare them",
    limits: DEPENDENCY_SOURCE_LIMITS,
    besideLimits: DEPENDENCY_BESIDE_LIMITS,
  });
  const { diff, revisions, repoFiles } = options;
  if (revisions === undefined || !("parsed" in diff)) return sources;
  const read = await readRequirementIncludes(deps, { revisions, diff: diff.parsed, repoFiles, links, sources });
  return readLockfileLinks(deps, { revisions, links, sources: read });
}

/** The selected files of a local diff at the base and at HEAD; empty sources, and no git call, when none is selected. */
async function readChangedSources(
  deps: GatherSourcesDeps,
  options: Pick<GatherSourcesOptions, "diff" | "revisions" | "checkout" | "log">,
  read: {
    select: (files: readonly DiffFile[]) => { base: string[]; head: string[]; beside?: string[] };
    what: string;
    effect: string;
    limits?: typeof DEPENDENCY_SOURCE_LIMITS;
    besideLimits?: typeof DEPENDENCY_BESIDE_LIMITS;
  },
): Promise<TestSources> {
  const { diff, revisions } = options;
  const unread = baseAndHeadUnread(options);
  if (unread !== null || revisions === undefined || !("parsed" in diff)) {
    return unavailableTestSources(unread ?? "reading git objects is not available");
  }
  const selected = read.select(diff.parsed);
  if ([selected.base, selected.head, selected.beside ?? []].every((paths) => paths.length === 0)) return emptySources();
  const sources = await readTestSources(deps, {
    revisions,
    diff: diff.parsed,
    select: read.select,
    limits: read.limits,
    besideLimits: read.besideLimits,
  });
  if ("unavailable" in sources.base) {
    options.log(`pharn-guard: could not read ${read.what} from git, so ${read.effect}: ${sources.base.unavailable}`);
  }
  return sources;
}

/**
 * A `file:` policy as the base commit has it, read from committed objects, so a change that edits the file cannot loosen
 * any setting the file may carry (core's `applyPolicy` unites the two copies); undefined without a `file:` policy. The
 * base is the commit the local diff named (`diffEnds`). Without a local diff it is `unreadable`, and core decides from
 * the diff whether that matters. The caller reads it before `applyPolicy`, and passes it to `applyPolicy` and to
 * `check()` as `policyFileBase`.
 */
export async function gatherPolicyFileBase(
  deps: GatherSourcesDeps,
  options: Pick<GatherSourcesOptions, "policy" | "diff" | "checkout" | "revisions">,
): Promise<PolicyFileBase | undefined> {
  const { policy, revisions } = options;
  if (policy?.source !== "file") return undefined;
  if (baseAndHeadUnread(options) !== null || revisions === undefined || policy.path === undefined) {
    return { kind: "unreadable" };
  }
  return readPolicyFileAt(deps, { rev: (await diffEnds(revisions)).base, path: policy.path });
}

/**
 * What the stale-instruction signals (SI01 to SI03) read, the hook commands of the agent settings files included;
 * undefined without a local diff. The reads are of committed objects in calls of their own.
 */
async function gatherStaleInstructionSources(
  deps: GatherSourcesDeps,
  options: GatherSourcesOptions,
): Promise<StaleInstructionSources | undefined> {
  const { diff, revisions } = options;
  if (options.checkout === "pr-number" || !("parsed" in diff)) return undefined;
  const sources = await readStaleInstructionSources(deps, {
    repoFiles: options.repoFiles,
    diff: diff.parsed,
    revisions,
  });
  if (sources !== undefined && "unavailable" in sources.instructions) {
    options.log(
      `pharn-guard: could not read the agent instruction files from git, so stale instructions are not checked: ${sources.instructions.unavailable}`,
    );
  }
  if (sources?.settings !== undefined && "unavailable" in sources.settings) {
    options.log(
      `pharn-guard: could not read the agent settings files from git, so their hook commands are not checked: ${sources.settings.unavailable}`,
    );
  }
  return sources;
}
