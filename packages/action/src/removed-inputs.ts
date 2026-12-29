/**
 * The inputs and `policy` values of the closed pharn.dev app, up to 0.18.0. A workflow that still sets one keeps running:
 * the runner passes an input that `action.yml` no longer declares through, so it is looked at once, for a notice. No text
 * here repeats a value. This is the only source file that names pharn.dev, and nothing here is a URL.
 */
import type { ActionDeps } from "./run.js";

/** Inputs that only the app used; any value, valid or not, is ignored. */
export const REMOVED_INPUTS: readonly string[] = Object.freeze(["upload", "upload-codeowners", "app-url"]);

/** What the step says when it fails on `policy: required`: a policy the workflow requires cannot be left out in silence. */
export const POLICY_REQUIRED_ERROR =
  'the policy input "required" has no policy to fetch: the pharn.dev app is closed; set file:<path> to use a policy ' +
  "file of the repository, or never to use none";

const POLICY_AUTO_NOTICE =
  'pharn-guard: the policy input "auto" uses no org policy: the pharn.dev app is closed, so nothing is fetched; remove ' +
  "the input, or set file:<path> to use a policy file of the repository";

/** One notice for `policy: auto`, which now means `never`. */
export function noticePolicyAuto(deps: Pick<ActionDeps, "notice">): void {
  deps.notice(POLICY_AUTO_NOTICE);
}

/** One notice that names every removed input the workflow still sets; none when it sets none. */
export function noticeRemovedInputs(deps: Pick<ActionDeps, "getInput" | "notice">): void {
  const set = REMOVED_INPUTS.filter((name) => deps.getInput(name).trim() !== "");
  if (set.length === 0) return;
  deps.notice(
    `pharn-guard: ${set.join(", ")} ${set.length === 1 ? "does" : "do"} nothing: the pharn.dev app is closed and ` +
      `nothing is uploaded; remove ${set.length === 1 ? "the input" : "the inputs"}`,
  );
}
