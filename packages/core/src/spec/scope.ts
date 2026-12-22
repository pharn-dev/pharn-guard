import type { DiffFile } from "../diff/unified.js";
import { compileGlob } from "../glob.js";
import { P14_GENERATED_FILES } from "../policy/rules/p14.js";
import type { TaskContract } from "./types.js";

/**
 * What a change may touch, as tests over one repo-relative path: the caller decides what an entry of a list means. A
 * contract's lists are globs; another list may hold literal paths, whose brackets and stars are plain characters.
 */
export interface PathScope {
  /** Absent: every path is allowed that is not protected. */
  allows?: (path: string) => boolean;
  protects?: (path: string) => boolean;
  /** A lockfile or a generated file outside the allowed paths is a finding too (a fix task lists all it allows). */
  countsGenerated?: true;
}

/** One changed path outside the scope. */
export interface ScopeFinding {
  path: string;
  rule: "outside-allowed" | "protected";
}

export interface ScopeResult {
  /** The distinct changed paths. */
  paths: number;
  /** One per path, in diff order. */
  findings: ScopeFinding[];
  /**
   * How many more paths are not in the allowed ones and are no finding, because they are a lockfile or a generated file.
   * Never a protected path.
   */
  generated: number;
}

/** A contract's lists compared with the diff, or why they were not. */
export type ContractScope = { checked: false; reason: "no-scope" | "no-diff" } | ({ checked: true } & ScopeResult);

/**
 * Judges every changed path against the scope: the path of each entry and, for a rename, its old path, each path once.
 * Only paths are read, so an edit, a deletion, a mode change, a link and a submodule are all alike. A path a protected
 * test matches is `protected`, also when it is outside the allowed ones and whatever its name: GitHub runs
 * `.github/workflows/x.generated.yml` like any other workflow. The files of `P14_GENERATED_FILES` are no finding only where
 * they would be `outside-allowed`, and by their own name only: a file renamed to a generated name is still judged by its
 * old path. Pure; one pass.
 */
export function checkPathScope(diff: readonly DiffFile[], scope: PathScope): ScopeResult {
  const isGenerated = P14_GENERATED_FILES.map((glob) => compileGlob(glob));
  const seen = new Set<string>();
  const findings: ScopeFinding[] = [];
  let generated = 0;
  const judge = (path: string): void => {
    if (seen.has(path)) return;
    seen.add(path);
    if (scope.protects?.(path) === true) {
      findings.push({ path, rule: "protected" });
      return;
    }
    if (scope.allows === undefined || scope.allows(path)) return;
    if (scope.countsGenerated !== true && isGenerated.some((matches) => matches(path))) generated++;
    else findings.push({ path, rule: "outside-allowed" });
  };
  for (const { path, oldPath } of diff) {
    judge(path);
    judge(oldPath);
  }
  return { paths: seen.size, findings, generated };
}

/** True when any of the globs matches; undefined for a list the contract does not have. */
function anyOf(globs: readonly string[] | undefined): ((path: string) => boolean) | undefined {
  if (globs === undefined) return undefined;
  const matchers = globs.map((glob) => compileGlob(glob));
  return (path) => matchers.some((matches) => matches(path));
}

/** The contract's `allowed_paths` and `protected_paths` against the whole diff; `diff` is null when it is unavailable. */
export function checkContractScope(contract: TaskContract, diff: readonly DiffFile[] | null): ContractScope {
  const allows = anyOf(contract.allowedPaths);
  const protects = anyOf(contract.protectedPaths);
  if (allows === undefined && protects === undefined) return { checked: false, reason: "no-scope" };
  if (diff === null) return { checked: false, reason: "no-diff" };
  return {
    checked: true,
    ...checkPathScope(diff, {
      ...(allows === undefined ? {} : { allows }),
      ...(protects === undefined ? {} : { protects }),
    }),
  };
}
