import type { AgentEvidence, AgentPrDetection, AgentPrIncomplete } from "../../agents.js";
import type { DiffFile } from "../../diff/unified.js";
import type { AgentConfigSources } from "../../secrets/scan.js";
import type { AgentTool } from "../../setup/summary.js";
import type { FixTaskInput } from "../../spec/fixTask.js";
import type { TaskContractInput } from "../../spec/types.js";
import type { TestSources } from "../../testSources.js";
import type { AgentPolicy } from "../agents.js";
import type { IgnoredSetting, ResolvedPolicy } from "../resolved.js";
import type { PolicySettingsOutcome, PolicySettingsSources } from "../settings/types.js";
import type { PolicyRuleId } from "../types.js";
import type { P15Exercise, P15SwapResult } from "./p15.js";

export type PolicyViolationSeverity = "block" | "warn" | "info";

/** One finding of an org-policy rule, with its effective severity. */
export interface PolicyViolation {
  /** The policy rule id (the full union, so later rules need no new type). */
  id: PolicyRuleId;
  severity: PolicyViolationSeverity;
  path: string | null;
  /**
   * The 1-based line of the entry or key the finding sits at; null when the finding is about a whole file, a missing
   * item or no file.
   */
  line: number | null;
  /** 1 to 300 characters; never file contents. */
  detail: string;
}

/** What the org-policy rules read: only data the check already has. */
export interface PolicyRuleInput {
  policy: ResolvedPolicy;
  agentSetupFileCount: number;
  /** The tools the agent setup inventory configures (`summarizeAgentSetup(files).tools`). */
  agentTools: readonly AgentTool[];
  repoFiles: readonly string[];
  /** The parsed diff, or null when the diff is unavailable. */
  diff: readonly DiffFile[] | null;
  /** The repo-relative path of the config in use, or null when it is outside the repository. */
  configPath: string | null;
  /** The settings the policy beat or may not set (the policy application's `ignored`). */
  ignored: readonly IgnoredSetting[];
  /** The agent PR detection of the run (one detection per check); absent when no PR facts were given. */
  agentPr?: AgentPrDetection | null;
  /** The effective agent policy (see `agentPolicyOf`); absent when no PR facts were given. */
  agentPolicy?: AgentPolicy;
  /**
   * The committed agent settings and MCP files, for P02 to P06 and P09's final levels (E3 item 23, policy settings).
   * Absent: those rules emit nothing and P09 keeps its warn.
   */
  settingsSources?: PolicySettingsSources;
  /**
   * The text of the agent instruction files at HEAD for P07, or why it could not be read; absent or null means P07 was
   * not asked to compare them and adds nothing.
   */
  agentInstructions?: AgentConfigSources | null;
  /**
   * The merge-base and head text of the agent settings, MCP, workflow and CODEOWNERS files the diff touches, for P13
   * (`selectSelfModificationPaths`). Absent: P13 was not asked and adds nothing.
   */
  selfModification?: TestSources;
  /**
   * The run's resolved `coverage.exclude` patterns (validated, as `check()` uses them), for rule P14: a path they match
   * is not counted. Absent: none.
   */
  coverageExclude?: readonly string[];
  /**
   * The incident ids the pull request names (`meta.fixes`, L3.2), for rule P15. Absent or empty: not a fix pull request,
   * and P15 does not judge it.
   */
  fixes?: readonly string[];
  /**
   * What the tests-exercise check found for rule P15, or why it could not run (`check()` computes it only when P15
   * judges the run). Absent while P15 judges: it fails closed.
   */
  fixExercise?: P15Exercise;
  /**
   * The result of the swap check (L3.5, CORE-786), the report's `swapCheck.result`, for rule P15 (see `P15SwapResult`).
   * Absent when the run read no usable swap report.
   */
  swapResult?: P15SwapResult;
  /**
   * True when the pull request edits the `file:` policy it is checked against and that file's merge-base copy was not
   * read as a document (`policyFileBaseUnknown`), for rules P15 and P16, which then fail closed. Absent otherwise. P11
   * and P14 read the same fact from `agentPolicy` (`listsIncomplete` with `policyFileEdited`).
   */
  policyFileBaseUnknown?: true;
  /**
   * The task contract the run read, or why there is none, for rule P16. Absent when nobody asked for one: P16 is then a
   * finding, except in a run whose caller declared the agent pull request (the CLI), which it does not judge.
   */
  taskContract?: TaskContractInput;
  /**
   * Present when the run judges an unattended fix (`isUnattendedFix`): P13 to P16 then apply at `block` whatever the
   * policy sets for them, P14 has caps, and P16 asks for `task` instead of a task contract. `addsTest`: the
   * change adds a line that is not blank or a comment to some test file, in any language.
   */
  unattendedFix?: { task: FixTaskInput; addsTest: boolean };
  /**
   * True when nobody can tell whether an agent's pull request names an incident, because its commits were not read
   * (`isIncidentUnknown`). Only P16 reads it: one finding at `block`. Never together with `unattendedFix`. Absent otherwise.
   */
  incidentUnknown?: true;
}

export interface PolicyEvaluation {
  violations: PolicyViolation[];
  /** How many violations of a rule a cap left out; every rule id is capped at 50. */
  omitted: Partial<Record<PolicyRuleId, number>>;
  /** The rule ids a policy file asked to lower and that were not lowered; distinct, in id order. */
  lowered: PolicyRuleId[];
  /** The agent policy settings a policy file asked to lower and that were not applied. */
  ignored: IgnoredSetting[];
  /** The evidence and the incomplete reason of the detection, when one ran. */
  agentPr?: { evidence: AgentEvidence[]; incomplete: AgentPrIncomplete | null };
  /**
   * True when the policy sets P15 to a level above the strictest this release applies (`P15_STRICTEST`), so its
   * violations carry the lower level and the POLICY_P15 message says so. Absent otherwise.
   */
  p15Capped?: true;
  /** True when P16 asks for a task contract and the CLI was given none, so the rule was not judged. Absent otherwise. */
  p16Unchecked?: true;
  /** True when the run judged an unattended fix (`agents.unattended_fixes`), which the messages say. Absent otherwise. */
  unattendedFix?: true;
  /**
   * What the settings reader found. Present only when a policy is in force and the sources were given (files or
   * unavailable); absent otherwise, never written as undefined or null.
   */
  settings?: PolicySettingsOutcome;
}

/** One raw finding of a rule before the policy's rule severities are applied. */
export interface RuleFinding {
  id: PolicyRuleId;
  /** The default severity of this finding's class. */
  fallback: PolicyViolationSeverity;
  path: string | null;
  /** The 1-based line of the entry or key; null for a whole file, a missing item or no file. */
  line: number | null;
  detail: string;
}
