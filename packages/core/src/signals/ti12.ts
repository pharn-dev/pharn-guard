import type { DiffFile } from "../diff/unified.js";
import type { TestIntegritySignal } from "../report.js";
import { isTestFile } from "../testFiles.js";
import type { PythonSourceIndexFile } from "../testIndex/pythonTypes.js";
import type { TestModuleMock } from "../testIndex/types.js";
import { cutCodeUnits } from "../text.js";
import {
  type ChangedFileIndex,
  changedFileIndex,
  changedSources,
  mockRequest,
  pythonPatchParts,
  resolveMock,
  resolvePythonModule,
  resolveRepoPath,
} from "./mockTargets.js";
import { exportsMoved } from "./movedExports.js";
import { type MockTarget, pythonSourceLookup, resolveMockTarget } from "./pythonDefinitions.js";
import { detailWithName } from "./testName.js";
import type { TouchedTests } from "./testPairs.js";
import { isRelativeSpecifier, type TsPathAliases } from "./tsPathAliases.js";

/** The longest specifier the detail shows, `…` included, in UTF-16 code units. */
const MAX_SPECIFIER = 120;

/**
 * The specifier as the detail shows it: every control character a space (the rule `detailWithName` applies to a name),
 * and, when longer than 120 code units, cut so the kept text plus `…` is at most 120, one unit shorter when the cut
 * would split a surrogate pair.
 */
function shownSpecifier(specifier: string): string {
  const clean = detailWithName("", specifier, "");
  return cutCodeUnits(clean, MAX_SPECIFIER);
}

function detailOf(mock: TestModuleMock, target: string): string {
  return detailWithName(
    `${mock.callee}("${shownSpecifier(mock.specifier ?? "")}") replaces `,
    target,
    ", a source file this change also edits, so the test may not run the code under review.",
  );
}

/** One mock of a target; `request` is the path a JS/TS mock asks for (`mockRequest`), null for a Python mock. */
interface Mocked {
  mock: TestModuleMock;
  request: string | null;
  /** For a base mock: the file it named at the merge base, when `atBase` was given and it named one. */
  named: string | null;
}

/** The target files (by id) a file's mocks resolve to, each with its mocks in the order they are read. */
type Targets = Map<number, Mocked[]>;

/** The id of the file a mock resolves to, null, or `"exhausted"` (the lookup budget ran out). */
type Resolve = (path: string, mock: TestModuleMock) => MockTarget;

/** The repository as TI12 needs it to tell which file a base mock named. */
export interface MockTree {
  /** The tracked files at HEAD. */
  repoFiles: readonly string[];
  /** The whole diff, vendored entries included. */
  wholeDiff: readonly DiffFile[];
}

/** The files at the merge base: the tracked files at HEAD without those the change brings, with those it takes away. */
function filesAtBase(tree: MockTree): ReadonlySet<string> {
  const files = new Set(tree.repoFiles);
  for (const file of tree.wholeDiff) {
    if (file.status === "added" || file.path !== file.oldPath) files.delete(file.path);
  }
  for (const file of tree.wholeDiff) if (file.status !== "added") files.add(file.oldPath);
  return files;
}

/** The targets a file's mocks resolve to against `path`; with `atBase`, each JS/TS mock with the base file it named. */
function targetsOf(
  path: string,
  mocks: readonly TestModuleMock[],
  resolve: Resolve,
  aliases: TsPathAliases | null | undefined,
  atBase?: ReadonlySet<string>,
): Targets {
  const targets: Targets = new Map();
  for (const mock of mocks) {
    const target = resolve(path, mock);
    if (target === null || target === "exhausted") continue;
    const asked = mockRequest(path, mock, aliases);
    const mocked: Mocked = {
      mock,
      request: asked === null ? null : `${asked.directory ? "directory" : "file"}:${asked.path}`,
      named:
        asked === null || atBase === undefined
          ? null
          : resolveRepoPath(asked.path, asked.directory, (file) => (atBase.has(file) ? file : undefined)),
    };
    const seen = targets.get(target);
    if (seen === undefined) targets.set(target, [mocked]);
    else seen.push(mocked);
  }
  return targets;
}

/**
 * The base targets that were real: those with a mock that named the target's own file at the merge base. The search
 * reads changed files only, so `./cart.js` beside an unchanged or deleted `cart.ts` falls through to a changed
 * `cart.tsx`, which that mock never replaced (CORE-1615). A Python mock keeps the target the search gave.
 */
function namedTargets(base: Targets, sources: ReadonlyMap<string, string>, files: ChangedFileIndex): Set<number> {
  const named = new Set<number>();
  for (const [target, mocks] of base) {
    const path = files.paths[target];
    if (mocks.some((m) => m.request === null || (m.named !== null && sources.get(m.named) === path))) named.add(target);
  }
  return named;
}

/**
 * What the JS/TS base mocks of `targets` ask for. A non-relative specifier that named no file at the merge base may be a
 * package (`axios` under a `baseUrl`), so it stands only for the same specifier, never for a path to a file the change adds.
 */
function requestsOf(targets: Targets, keep: (target: number) => boolean): string[] {
  const requests: string[] = [];
  for (const [target, mocks] of targets) {
    if (!keep(target)) continue;
    for (const { mock, request, named } of mocks) {
      if (request === null) continue;
      const specifier = mock.specifier ?? "";
      requests.push(named === null && !isRelativeSpecifier(specifier) ? `specifier:${specifier}` : request);
    }
  }
  return requests;
}

/** The module search alone, as ids of `index`: a JS mock by relative path or tsconfig alias, a Python mock by longest prefix. */
function moduleSearch(
  changed: ReadonlyMap<string, string>,
  index: ChangedFileIndex,
  aliases?: TsPathAliases | null,
): Resolve {
  return (path, mock) => {
    const parts = pythonPatchParts(mock);
    if (parts === null) {
      const target = resolveMock(path, mock, changed, aliases);
      return target === null ? null : (index.idOf.get(target) ?? null);
    }
    const hit = resolvePythonModule(parts, index, parts.length - 1, 1);
    return hit === null || hit === "exhausted" ? null : hit.id;
  };
}

/** The changed sources (`changedSources`) plus every source file the diff deletes, each mapped to its own path. */
function changedOrDeletedSources(diff: readonly DiffFile[], changed: ReadonlyMap<string, string>): Map<string, string> {
  const sources = new Map(changed);
  for (const file of diff) {
    if (file.status === "deleted" && !isTestFile(file.path)) sources.set(file.path, file.path);
  }
  return sources;
}

/**
 * TI12, a module under test mocked. A mock new at head (a `vi.mock`, `vi.doMock`, `jest.mock`, `jest.doMock`,
 * `jest.setMock`, `jest.unstable_mockModule`, `mock.module` / `<id>.mock.module` or Python patch call; for JS/TS, with
 * a string literal, dynamic `import` or single-argument `resolve` call on `require` of one) whose specifier resolves to a source
 * file the diff adds, modifies or renames is one `warn` finding per test file and target, at the head path and the line
 * of the file's first such mock. JS/TS specifiers resolve by relative path or, when `aliases` (from the root
 * `tsconfig.json` `paths` and `baseUrl` at the merge base) is given, by path alias or as a path under `baseUrl`. A mock is not new when the same file's base mocks
 * resolved to the same target, or when another compared test file had a mock of the target at base and has none at head
 * (the mock moved), or when it followed a moved module: the same compared file mocked another source file at base
 * (changed or deleted) that it no longer mocks at head, read by the module search alone, and the diff moves at least
 * one export from that file to the target (`exportsMoved`). The detail is fixed text around the callee, the sanitized
 * specifier (cut to 120 code units) and the target path; no test name or body text reaches it.
 *
 * With `tree`, a base JS/TS mock is a mock of the changed file only when that is the file it named at the merge base
 * (`namedTargets`), or when the diff moves an export from the file it named to the changed one (`exportsMoved`). A mock
 * that asks for the same path as a base mock of the file, or as one another compared file dropped, is that mock and not
 * new, whatever file now has the name; a non-relative base mock that named no file then may be a package, and stands
 * only for the same specifier. Head mocks resolve against the changed files alone, on purpose: a bundler may
 * load `cart.js` for `./cart` beside an unchanged `cart.ts`, so an unchanged file never hides a changed one.
 *
 * A Python mock counts only when the patched definition is changed (`resolveMockTarget`, over the changed Python
 * sources the index gives, `sources`): the finding names the changed file the patch target's module prefix names, which
 * is also the target base and head are compared by, and a mock the rule cannot decide keeps today's warning (a source
 * that was not read, a name not found, a star import or a name bound again, a lookup past a cap). With no `sources`
 * every Python target is unread, so the result equals the module search alone.
 * Base and head mocks go through the same rule. The lookup spends at most a fixed budget of charged units per call; a
 * call that spends it is resolved again as a whole by the module search alone, which costs one walk per Python mock, at
 * most the code units of its specifier. Files are integer ids in every table, so no lookup hashes a path.
 */
export function detectTI12(
  touched: Pick<TouchedTests, "pairs" | "added">,
  diff: readonly DiffFile[],
  sources?: readonly PythonSourceIndexFile[] | undefined,
  aliases?: TsPathAliases | null,
  tree: MockTree = { repoFiles: [], wholeDiff: diff },
): TestIntegritySignal[] {
  const changed = changedSources(diff);
  if (changed.size === 0) return [];
  const files = changedFileIndex(changed);
  const lookup = pythonSourceLookup(sources, diff, files);
  const withDeleted = changedOrDeletedSources(diff, changed);
  const withDeletedFiles = changedFileIndex(withDeleted);
  const entries = new Map(diff.map((file) => [file.path, file]));
  const atBase = filesAtBase(tree);

  const plan = (resolve: Resolve) => ({
    compared: touched.pairs.map((file) => ({
      file,
      base: targetsOf(file.basePath, file.baseMocks, resolve, aliases, atBase),
      head: targetsOf(file.headPath, file.headMocks, resolve, aliases),
    })),
    added: touched.added.map((file) => ({ file, head: targetsOf(file.headPath, file.headMocks, resolve, aliases) })),
  });
  let resolved = plan((path, mock) => resolveMockTarget(path, mock, changed, files, lookup, aliases));
  if (lookup.exhausted) {
    // All or nothing: base, head and the moved set are always built by one rule.
    resolved = plan(moduleSearch(changed, files, aliases));
  }
  const { compared, added } = resolved;
  // The sources each compared file mocked at base and no longer mocks at head, a deleted source included, by the module
  // search alone (CORE-644): a head mock that followed a module moved in this change is not new.
  const byModule = moduleSearch(withDeleted, withDeletedFiles, aliases);
  const dropped = touched.pairs.map((file) => {
    const head = targetsOf(file.headPath, file.headMocks, byModule, aliases);
    const base = targetsOf(file.basePath, file.baseMocks, byModule, aliases, atBase);
    return [...namedTargets(base, withDeleted, withDeletedFiles)]
      .filter((t) => !head.has(t))
      .map((t) => withDeletedFiles.paths[t] as string);
  });
  // A target a compared file mocked at base and no longer mocks at head moved: a mock of it elsewhere is not new.
  const moved = new Set<number>();
  const movedRequests = new Set<string>();
  for (const { base, head } of compared) {
    for (const target of namedTargets(base, changed, files)) if (!head.has(target)) moved.add(target);
    for (const request of requestsOf(base, (target) => !head.has(target))) movedRequests.add(request);
  }
  // Each file and target is read once: the names a target's files share bound the pairs, not the number of mocks.
  const movedInto = new Map<string, boolean>();
  const tookExport = (from: string | null, to: string): boolean => {
    if (from === null || from === to) return false;
    const key = `${from}\n${to}`;
    const known = movedInto.get(key) ?? exportsMoved(entries.get(from), entries.get(to));
    movedInto.set(key, known);
    return known;
  };

  const found: TestIntegritySignal[] = [];
  const report = (headPath: string, head: Targets, base: Targets, gone: readonly string[]) => {
    const named = namedTargets(base, changed, files);
    const requests = new Set(requestsOf(base, () => true));
    for (const [target, mocks] of head) {
      if (named.has(target) || moved.has(target)) continue;
      const path = files.paths[target] as string;
      // The file the base mock named became the target: `cart.ts` rewritten as `cart.tsx`.
      if ((base.get(target) ?? []).some((m) => tookExport(m.named, path))) continue;
      let mock: TestModuleMock | undefined;
      for (const m of mocks) {
        const asked = m.request === null ? [] : [m.request, `specifier:${m.mock.specifier}`];
        if (asked.some((request) => requests.has(request) || movedRequests.has(request))) continue;
        if (mock === undefined || m.mock.line < mock.line) mock = m.mock;
      }
      if (mock === undefined) continue;
      // The file's mock followed a module moved in this change: the same mock as at base, at the module's new path.
      if (gone.some((old) => exportsMoved(entries.get(old), entries.get(path)))) continue;
      found.push({ id: "TI12", severity: "warn", path: headPath, line: mock.line, detail: detailOf(mock, path) });
    }
  };
  for (const [i, { file, base, head }] of compared.entries()) report(file.headPath, head, base, dropped[i] ?? []);
  for (const { file, head } of added) report(file.headPath, head, new Map(), []);
  return found;
}
