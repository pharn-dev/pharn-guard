import { noticePolicyAuto, POLICY_REQUIRED_ERROR } from "./removed-inputs.js";
import type { ActionDeps } from "./run.js";

/** What the `policy` input chose. */
export type PolicyChoice = { kind: "never" } | { kind: "file"; path: string };

const POLICY_INPUT_ERROR = "the policy input must be never or file:<path>";

/**
 * Reads the `policy` input: empty or `never` (no policy), or `file:<path>` (the policy file the pull request carries).
 * Two values of earlier releases are still known: `auto` means `never`, with a notice, and `required` throws, so the step
 * fails whatever `fail-on-verdict` says. The names and the `file:` prefix are case-sensitive. Anything else throws one
 * fixed Error that never repeats the value.
 */
export function parsePolicyInput(value: string, deps: Pick<ActionDeps, "notice">): PolicyChoice {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "never") return { kind: "never" };
  if (trimmed === "auto") {
    noticePolicyAuto(deps);
    return { kind: "never" };
  }
  if (trimmed === "required") throw new Error(POLICY_REQUIRED_ERROR);
  if (trimmed.startsWith("file:")) return { kind: "file", path: trimmed.slice("file:".length).trim() };
  throw new Error(POLICY_INPUT_ERROR);
}
