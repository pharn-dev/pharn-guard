import { compileGlob } from "../../glob.js";
import type { TaskContractInput } from "../../spec/types.js";
import type { ResolvedPolicy } from "../resolved.js";
import { resolveKeyedSeverity } from "./severity.js";
import type { PolicyRuleInput, PolicyViolationSeverity, RuleFinding } from "./types.js";

/** How every P16 detail starts; one of the fixed reasons below follows. */
export const P16_DETAIL_PREFIX = "agent PR has no usable task contract: ";
/** What a detail ends with when the policy file is edited and its merge-base copy was not read. */
const BASE_UNREADABLE_WORDS =
  "; the policy file is edited and unreadable at the merge base, so P16 applies at block with no exemption";

/**
 * The settings of P16: `agents.task_contract` and `policy.rules.P16`, the stricter of the two. A null severity is off,
 * the default, so a policy that names neither changes nothing. A `file:` policy the pull request edits comes united with
 * its merge-base copy (`uniteFilePolicy`). With `baseUnknown` (`policyFileBaseUnknown`: that copy was not read) a policy
 * that sets P16 applies it at `block` with no exemption. One that does not set it stays off, because whether the
 * merge-base copy did is unknown and such a run fails on P09. `lowered` says `policy.rules.P16` is below its merge-base
 * value. Pure.
 */
export function p16Settings(
  policy: ResolvedPolicy | undefined,
  baseUnknown = false,
): { severity: PolicyViolationSeverity | null; exempt: readonly string[]; lowered: boolean } {
  if (policy === undefined) return { severity: null, exempt: [], lowered: false };
  const { severity, lowered } = resolveKeyedSeverity(policy, "P16", {
    feature: (document) => document.agents?.task_contract,
    featureSetting: "agents.task_contract",
    fallback: "off",
  });
  if (severity !== null && baseUnknown && policy.source === "file") return { severity: "block", exempt: [], lowered };
  return { severity, exempt: policy.document?.agents?.task_contract_exempt ?? [], lowered };
}

/** True when the diff is there, is not empty, and every path of it, a rename's old one too, matches an exempt glob. */
function isExempt(diff: PolicyRuleInput["diff"], exempt: readonly string[]): boolean {
  if (diff === null || diff.length === 0 || exempt.length === 0) return false;
  const matchers = exempt.map((glob) => compileGlob(glob));
  const matches = (path: string) => matchers.some((matcher) => matcher(path));
  return diff.every((entry) => matches(entry.path) && matches(entry.oldPath));
}

/** The severity P16 has for this run, or null when it asks nothing of it: off, not an agent's, or an exempt change. */
function demandOf(input: PolicyRuleInput): PolicyViolationSeverity | null {
  const { severity, exempt } = p16Settings(input.policy, input.policyFileBaseUnknown === true);
  if (severity === null || input.agentPr?.isAgentPr !== true || isExempt(input.diff, exempt)) return null;
  return severity;
}

/**
 * True when nobody gave a contract to a run whose caller declared the agent pull request: the CLI without
 * `--task-contract`, which sees no description. The Action never sets that evidence.
 */
const nobodyCouldSay = (input: PolicyRuleInput): boolean =>
  input.taskContract === undefined && input.agentPr?.evidence.includes("caller-declared") === true;

/** Why no contract is in use, in fixed words: never a task id, a glob, a label or a login. */
function reasonWords(contract: Extract<TaskContractInput, { source: "none" }> | undefined): string {
  if (contract === undefined) return "this run read no task contract";
  switch (contract.reason) {
    case "no-block":
      return "its description holds no pharn-task-contract block";
    case "unusable":
      return contract.from === "file"
        ? "the file the caller named cannot be used"
        : "the block in its description cannot be used";
    case "reference-only":
      if (contract.app === undefined) return "the file names only a task id, and the CLI asks nobody";
      return contract.app === "not-asked"
        ? "its description names only a task id, and this run could not ask pharn.dev for its contract"
        : "its description names only a task id, and pharn.dev gave no contract for it";
    case "description-unreadable":
      return "its description could not be read";
    case "no-pull-request":
      return "this event reads no description; run the check on pull_request";
  }
}

/**
 * P16, an agent pull request must carry a task contract. Runs only for an agent pull request under an app or file policy
 * that sets it, and not for an exempt change, which is tested before the contract: a docs-only change passes even when
 * the description cannot be read. A contract in use meets it, from pharn.dev, the description or the caller's file, and
 * whoever approved it; what it says is not judged. Otherwise there is one path-less finding that says why there is none,
 * a contract that could not be read included (fail closed). A run that cannot tell is not judged (`p16Unchecked`). The
 * severity is resolved here, so the finding's `fallback` is its severity.
 */
export function detectP16(input: PolicyRuleInput): RuleFinding[] {
  const severity = demandOf(input);
  if (severity === null) return [];
  const contract = input.taskContract;
  if ((contract !== undefined && contract.source !== "none") || nobodyCouldSay(input)) return [];
  const suffix = input.policyFileBaseUnknown === true ? BASE_UNREADABLE_WORDS : "";
  const detail = `${P16_DETAIL_PREFIX}${reasonWords(contract)}${suffix}`;
  return [{ id: "P16", fallback: severity, path: null, line: null, detail }];
}

/** True when P16 asks for a contract and the run has no way to tell whether there is one; it is then not judged. */
export function p16Unchecked(input: PolicyRuleInput): boolean {
  return demandOf(input) !== null && nobodyCouldSay(input);
}
