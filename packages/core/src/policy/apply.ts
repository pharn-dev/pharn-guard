import type { ResolvedInputs } from "../inputs.js";
import type { TestIntegrityMode } from "../report.js";
import type { AgentTool } from "../setup/summary.js";
import type { TestIntegrityModeSettings } from "../testIntegrityMode.js";
import { byCodeUnit } from "../text.js";
import type { PolicyFileBase } from "./agents.js";
import type { IgnoredSetting, ResolvedPolicy, SignalOverrides } from "./resolved.js";
import type { PolicyDocument } from "./types.js";
import { uniteFilePolicy } from "./unite.js";

/** The settings a policy is applied to: what `resolveInputs` made of `.pharn/ci.yml` and the flags or the Action inputs. */
export interface PolicyLayers {
  resolved: ResolvedInputs;
}

/** The effective settings after the policy, the policy settings that were not applied, and what `check()` still needs. */
export interface PolicyApplication {
  /** The settings a run uses: `layers.resolved` with the policy applied. Unchanged for a policy of source none. */
  inputs: ResolvedInputs;
  /** Sorted by setting, each once. */
  ignored: IgnoredSetting[];
  /** Per-signal severities for `check()`, absent when the policy sets none. */
  signalOverrides?: SignalOverrides;
  /**
   * The policy the run uses from here on, for `gatherSources` and `check()`: for a `file:` policy whose merge-base copy
   * was read as a document, the united policy (`uniteFilePolicy`); the input policy, unchanged, for every other.
   * `applyPolicy` always sets it; it is optional only so that a caller that builds the type by hand (a run with no
   * policy) need not.
   */
  policy?: ResolvedPolicy;
  /**
   * What the layers (the inputs or flags and `.pharn/ci.yml`) require of agent setup on their own, before the policy's
   * `setup.require` and `setup.expect` are folded into `inputs`: for `check()`, so that P01's level, which is the level
   * of the policy's own requirement, never lowers theirs (CORE-1251). `applyPolicy` always sets it.
   */
  agentSetupBeforePolicy?: AgentSetupBeforePolicy;
}

/** The agent setup the layers require before an org policy is applied (see `PolicyApplication.agentSetupBeforePolicy`). */
export interface AgentSetupBeforePolicy {
  require: boolean;
  expect: AgentTool[];
}

const STRICTNESS: Readonly<Record<TestIntegrityMode, number>> = { off: 0, warn: 1, block: 2 };

/**
 * Applies an org policy to the settings of a run. Pure: nothing is read or changed. The pull request carries the policy
 * file, so it can only tighten: a higher threshold, `setup.require: true`, a stricter mode, more `setup.expect` and
 * higher signal severities. `coverage.exclude`, `coverage.root`, `test_integrity.accept_label`, `policy.required`,
 * `agents.unattended_fixes`, `dependencies.registries` and `dependencies.allowed_hosts` are `not-allowed`; a lower value
 * than the settings already give is `looser`. Both are recorded and not applied. `dependencies` goes into the dependency
 * settings layers (`applyDependencies`). Every other key is carried in the document, not applied.
 *
 * With `base`, the merge-base copy of the policy as the caller read it, the head copy is first united with it
 * (`uniteFilePolicy`) and the united document is what is applied and what `PolicyApplication.policy` carries, so a pull
 * request that edits the file cannot loosen any setting the file may carry. The records of a head value that is looser
 * than the settings or the default are made from the head copy; the united document adds a `looser` record for each
 * setting whose head value is looser than the base's. Without a document `base` or with no policy, nothing is united and
 * the result is the one `applyPolicy(layers, policy)` gives.
 */
export function applyPolicy(layers: PolicyLayers, policy: ResolvedPolicy, base?: PolicyFileBase): PolicyApplication {
  const united = uniteFilePolicy(policy, base);
  const applied = united.policy;
  const document = applied.document;
  const agentSetupBeforePolicy: AgentSetupBeforePolicy = {
    require: layers.resolved.requireAgentSetup,
    expect: [...(layers.resolved.expectAgentSetup ?? [])],
  };
  if (applied.source === "none" || document === null) {
    return { inputs: layers.resolved, ignored: [], policy: applied, agentSetupBeforePolicy };
  }
  // What the head copy carries: the records of a value looser than the layers or the default read it, not the united one.
  const head = applied.copies?.head ?? document;
  const ignored: IgnoredSetting[] = [];
  const inputs: ResolvedInputs = { ...layers.resolved };

  applyCoverage(layers, document, head, inputs, ignored);
  applySetup(layers, document, head, inputs, ignored);
  const modeSettings = applyMode(layers, document, head, ignored);
  if (modeSettings !== undefined) inputs.testIntegrityMode = modeSettings;
  applyDependencies(layers, document, inputs, ignored);

  const integrity = document.test_integrity;
  const result: PolicyApplication = { inputs, ignored: [], policy: applied, agentSetupBeforePolicy };
  if (integrity?.signals !== undefined && Object.keys(integrity.signals).length > 0) {
    result.signalOverrides = {
      severities: { ...integrity.signals },
      ...(applied.copies === undefined
        ? {}
        : {
            copies: {
              head: { ...applied.copies.head.test_integrity?.signals },
              base: { ...applied.copies.base.test_integrity?.signals },
            },
          }),
    };
  }
  if (integrity?.accept_label !== undefined) {
    ignored.push({ setting: "test_integrity.accept_label", reason: "not-allowed" });
  }
  if (document.policy?.required !== undefined) {
    ignored.push({ setting: "policy.required", reason: "not-allowed" });
  }
  if (document.agents?.unattended_fixes !== undefined) {
    ignored.push({ setting: "agents.unattended_fixes", reason: "not-allowed" });
  }

  // The head-vs-base records come last, so a record with numbers (a threshold) wins over the united one without.
  ignored.push(...united.ignored);
  const seen = new Set<string>();
  result.ignored = ignored
    .filter((record) => {
      if (seen.has(record.setting)) return false;
      seen.add(record.setting);
      return true;
    })
    .sort((a, b) => byCodeUnit(a.setting, b.setting));
  return result;
}

function applyCoverage(
  layers: PolicyLayers,
  document: PolicyDocument,
  headDocument: PolicyDocument,
  inputs: ResolvedInputs,
  ignored: IgnoredSetting[],
): void {
  const coverage = document.coverage;
  if (coverage === undefined) return;

  // Threshold: the largest of the policy's and the value in force (the larger of the input and the config). The head
  // copy's value is recorded whenever it is below the threshold that applies, whether the settings or the copy at the
  // base commit (united into `theirs`) raised it, with both numbers.
  if (coverage.threshold !== undefined) {
    const theirs = coverage.threshold;
    const inForce = layers.resolved.threshold;
    const applied = inForce === null ? theirs : Math.max(theirs, inForce);
    const headValue = headDocument.coverage?.threshold;
    if (headValue !== undefined && headValue < applied) {
      ignored.push({ setting: "coverage.threshold", reason: "looser", given: headValue, applied });
    }
    inputs.threshold = applied;
  }
  if (coverage.exclude !== undefined && coverage.exclude.length > 0) {
    ignored.push({ setting: "coverage.exclude", reason: "not-allowed" });
  }
  if (coverage.root !== undefined) ignored.push({ setting: "coverage.root", reason: "not-allowed" });
}

function applySetup(
  layers: PolicyLayers,
  document: PolicyDocument,
  headDocument: PolicyDocument,
  inputs: ResolvedInputs,
  ignored: IgnoredSetting[],
): void {
  const { resolved } = layers;
  const setup = document.setup;
  if (setup === undefined) return;

  // setup.require: true wins over any lower false; false changes nothing.
  if (setup.require === true) inputs.requireAgentSetup = true;
  // A `false` over a requirement the settings give is `looser`, whether or not the merge-base copy's `true` made the
  // united value true: the record reads the head copy.
  if (headDocument.setup?.require === false && resolved.requireAgentSetup) {
    ignored.push({ setting: "setup.require", reason: "looser" });
  }

  // setup.expect: the union of every layer, the lower ones first, each once; absent when empty.
  if (setup.expect !== undefined) {
    const union = [...new Set([...(resolved.expectAgentSetup ?? []), ...setup.expect])];
    if (union.length > 0) inputs.expectAgentSetup = union;
  }
}

/**
 * The policy's `dependencies` added to the dependency settings (A13; `resolveDependencySettings` applies them). Its
 * `registries` would narrow what is looked up, and its `allowed_hosts` would loosen D05, so both are `not-allowed`.
 */
function applyDependencies(
  layers: PolicyLayers,
  document: PolicyDocument,
  inputs: ResolvedInputs,
  ignored: IgnoredSetting[],
): void {
  const deps = document.dependencies;
  if (deps === undefined) return;
  if (deps.registries !== undefined) ignored.push({ setting: "dependencies.registries", reason: "not-allowed" });
  if (deps.allowed_hosts !== undefined && deps.allowed_hosts.length > 0) {
    ignored.push({ setting: "dependencies.allowed_hosts", reason: "not-allowed" });
  }
  inputs.dependencies = {
    ...layers.resolved.dependencies,
    policy: {
      ...(deps.lookup === undefined ? {} : { lookup: deps.lookup }),
      ...(deps.min_age_days === undefined ? {} : { minAgeDays: deps.min_age_days }),
      ...(deps.min_weekly_downloads === undefined ? {} : { minWeeklyDownloads: deps.min_weekly_downloads }),
    },
  };
}

/**
 * The mode settings with the policy's mode added, and a record when that mode is looser than the one in force. Undefined
 * when neither the policy nor a layer names a mode.
 */
function applyMode(
  layers: PolicyLayers,
  document: PolicyDocument,
  headDocument: PolicyDocument,
  ignored: IgnoredSetting[],
): TestIntegrityModeSettings | undefined {
  const given = layers.resolved.testIntegrityMode;
  const mode = document.test_integrity?.mode;
  if (mode === undefined) return given;
  // What the input and the config already give (the config can only raise the input, which defaults to warn).
  // A looser file mode is recorded over the default too, not only over a set input or config (review finding 14).
  const inForce = given?.input ?? "warn";
  const today = given?.config !== undefined && STRICTNESS[given.config] > STRICTNESS[inForce] ? given.config : inForce;
  // The head copy's mode: the united one may be the merge base's, which is never looser than the settings.
  const headMode = headDocument.test_integrity?.mode;
  if (headMode !== undefined && STRICTNESS[headMode] < STRICTNESS[today]) {
    ignored.push({ setting: "test_integrity.mode", reason: "looser" });
  }
  return { ...given, policy: mode };
}
