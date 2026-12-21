import { type CoverageFormatChoice, chooseCoverageFormat, DETECTION_PREFIX } from "./coverage/detect.js";
import { parseCoverageCounted } from "./coverage/index.js";
import { createLcovReader } from "./coverage/lcov.js";
import type { CoverageFormatSelection, CoverageMap, ParseCoverageOptions } from "./coverage/types.js";
import { createUnifiedDiffReader, type DiffFile } from "./diff/unified.js";
import { injectionTextPriority, keepInjectionText } from "./injection/scan.js";
import { createLineSplitter } from "./lines.js";
import { keepPythonSourceRanges } from "./signals/pythonSourceFiles.js";
import { keepSignalFileText } from "./signals/signalFiles.js";

/**
 * Read one coverage file that arrives as a stream of text chunks.
 *
 * The first `DETECTION_PREFIX` characters settle the format (`chooseCoverageFormat`, which gives what the whole
 * text would give). An empty or unrecognized file is not read further: the stream is released with `return()` and
 * the map is empty. lcov is parsed line by line, so memory holds the coverage map and not the text. Cobertura is
 * parsed from one string, so a file past the longest string the engine can build fails with the engine's own
 * RangeError, which is not caught or reworded. A rejection of the stream rejects the promise; no partial map is
 * returned. `skipped` is the number of malformed records dropped from the file (0 for an empty or unrecognized one).
 */
export async function readCoverageChunks(
  chunks: AsyncIterable<string>,
  selection: CoverageFormatSelection,
  options: ParseCoverageOptions = {},
): Promise<{ choice: CoverageFormatChoice; parsed: CoverageMap; skipped: number }> {
  const iterator = chunks[Symbol.asyncIterator]();
  let finished = false;

  /** The next chunk, or null at the end of the stream. A stream that throws is finished too. */
  const pull = async (): Promise<string | null> => {
    try {
      const next = await iterator.next();
      if (next.done) {
        finished = true;
        return null;
      }
      return next.value;
    } catch (error) {
      finished = true;
      throw error;
    }
  };

  try {
    let prefix = "";
    while (prefix.length < DETECTION_PREFIX) {
      const chunk = await pull();
      if (chunk === null) break;
      prefix += chunk;
    }

    const choice = chooseCoverageFormat(prefix, selection);
    if (choice.format === "empty" || choice.format === "unknown") return { choice, parsed: new Map(), skipped: 0 };

    if (choice.format === "lcov") {
      const splitter = createLineSplitter();
      const reader = createLcovReader(options);
      const feed = (chunk: string): void => {
        for (const line of splitter.push(chunk)) reader.push(line);
      };
      feed(prefix);
      for (let chunk = await pull(); chunk !== null; chunk = await pull()) feed(chunk);
      for (const line of splitter.finish()) reader.push(line);
      const parsed = reader.finish();
      return { choice, parsed, skipped: reader.skipped() };
    }

    let text = prefix;
    for (let chunk = await pull(); chunk !== null; chunk = await pull()) text += chunk;
    const { map, skipped } = parseCoverageCounted(text, choice.format, options);
    return { choice, parsed: map, skipped };
  } finally {
    if (!finished) await iterator.return?.();
  }
}

/** What `readDiffChunks` needs to pick the files whose line text it keeps: the config in use and the repository root. */
export interface ReadDiffOptions {
  /** The config path the check will be given (`configPath`); absent means `.pharn/ci.yml`. */
  configPath?: string | undefined;
  /** The absolute repository root, used to make an absolute config path repo-relative. */
  repoRoot?: string | undefined;
  /**
   * `true` asks for the new-side hunk ranges (`newRanges`) of the Python source files (`.py`, not a test file), which
   * TI12 reads to tell the lines a change touches. Absent or false gives exactly the output without them.
   */
  pythonSourceRanges?: boolean | undefined;
}

/**
 * Read a unified diff that arrives as a stream of text chunks, line by line. A rejection of the stream rejects the
 * promise, so a failed diff yields nothing. The text of added and removed lines is kept for test files, the config in
 * use, workflow files, every `package.json`, the pytest config files (`pytest.ini`, `pyproject.toml`, `setup.cfg`,
 * `tox.ini`) and the JavaScript, TypeScript and Python source files only (bounded per
 * file, see `MAX_KEPT_LINES`), as `check()` keeps it when it parses a diff
 * text, so both paths give the same files. The full text of the added lines of every file outside the default
 * prompt-injection exemptions is kept too (`addedText`, bounded per file and per diff, with agent instruction and
 * Markdown files in a budget of their own), for the content scan. With `pythonSourceRanges: true` the Python source
 * files also carry the new-side range of each hunk (`newRanges`, the last key of the entry); without it the entries are
 * exactly what they are without ranges.
 */
export async function readDiffChunks(
  chunks: AsyncIterable<string>,
  options: ReadDiffOptions = {},
): Promise<DiffFile[]> {
  const splitter = createLineSplitter();
  const reader = createUnifiedDiffReader({
    keepText: keepSignalFileText(options.configPath, options.repoRoot),
    keepAddedText: keepInjectionText,
    priorityAddedText: injectionTextPriority,
    ...(options.pythonSourceRanges === true ? { keepRanges: keepPythonSourceRanges } : {}),
  });
  for await (const chunk of chunks) {
    for (const line of splitter.push(chunk)) reader.push(line);
  }
  for (const line of splitter.finish()) reader.push(line);
  return reader.finish();
}

/**
 * Read a diff made without rename detection (`gitDiffArgs` with `renames: false`) and keep the files it adds at one of
 * `paths`, with all their text in `addedText`, within the per-file bound and the two diff-wide budgets: one for the paths
 * whose value is true (`selectRenamedTextPaths`), one for the rest. It is how the prompt-injection scan reads a file
 * renamed into its scope: the first diff shows none of its unchanged lines.
 */
export async function readWholeTextChunks(
  chunks: AsyncIterable<string>,
  paths: ReadonlyMap<string, boolean>,
): Promise<DiffFile[]> {
  const splitter = createLineSplitter();
  const reader = createUnifiedDiffReader({
    keepAddedText: ({ path }) => paths.has(path),
    priorityAddedText: ({ path }) => paths.get(path) === true,
  });
  for await (const chunk of chunks) {
    for (const line of splitter.push(chunk)) reader.push(line);
  }
  for (const line of splitter.finish()) reader.push(line);
  return reader.finish().filter((file) => file.status === "added" && paths.has(file.path));
}

/**
 * Read a diff made with `--text` (`gitDiffArgs` with `text: true`) for verified UTF-8 paths that an attribute marked
 * binary (`selectBinaryInjectionPaths`), keeping their added lines in `addedText` within the reader's bounds.
 */
export async function readBinaryTextChunks(
  chunks: AsyncIterable<string>,
  paths: ReadonlySet<string>,
): Promise<DiffFile[]> {
  const splitter = createLineSplitter();
  const reader = createUnifiedDiffReader({
    keepAddedText: ({ path }) => paths.has(path),
  });
  for await (const chunk of chunks) {
    for (const line of splitter.push(chunk)) reader.push(line);
  }
  for (const line of splitter.finish()) reader.push(line);
  return reader.finish().filter((file) => file.status !== "deleted" && paths.has(file.path));
}
