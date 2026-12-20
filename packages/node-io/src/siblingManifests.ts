import { SIBLING_MANIFEST_LIMITS, type TestSourceSide } from "@pharn-guard/core";
import type { GitBatchDeps } from "./gitBlobs.js";
import type { RunRevisions } from "./revisions.js";
import { readTestSources } from "./testSources.js";

/**
 * The manifests of linked workspace packages the dependency lookups ask for (`planDependencyLookups`), from the merge
 * base, so the change under review cannot have written them. A git failure makes the side `unavailable`; never throws.
 */
export async function readSiblingManifests(
  deps: GitBatchDeps,
  options: { revisions: RunRevisions; paths: readonly string[] },
): Promise<TestSourceSide> {
  const sources = await readTestSources(deps, {
    revisions: options.revisions,
    diff: [],
    select: () => ({ base: [...options.paths], head: [] }),
    limits: SIBLING_MANIFEST_LIMITS,
  });
  return sources.base;
}
