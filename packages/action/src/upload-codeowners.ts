import { buildUploadCodeowners, type UploadCodeowners } from "@pharn-guard/core";
import { readCodeownersAt } from "@pharn-guard/node-io";
import type { ActionContext, ActionDeps } from "./run.js";
import type { UploadChoice } from "./upload-input.js";

// The `upload-codeowners` input: the upload's meta.json also carries the CODEOWNERS rules of the default branch. Each
// run with the input on logs at most one line about it: counts and fixed words, never a pattern or an owner. The lines
// are info, not warnings, because a workflow that also runs on pull requests repeats them on every one.

/** The line of a run that is not a push of the default branch. */
export const CODEOWNERS_NOT_DEFAULT_BRANCH_LINE =
  "pharn-guard: upload-codeowners is set, but CODEOWNERS rules are sent only from a push run of the default branch, so this run sends none; a workflow with no push trigger for that branch never sends them (docs/upload.md)";
/** The line of a run whose `upload` input is `never`. */
export const CODEOWNERS_UPLOAD_NEVER_LINE =
  "pharn-guard: upload-codeowners is set, but upload is never, so no CODEOWNERS rules are sent";
/** The line of a default-branch run whose commit has no CODEOWNERS file. */
export const CODEOWNERS_ABSENT_LINE =
  "pharn-guard: no CODEOWNERS file at the pushed commit, so the upload carries no rules";

/**
 * Each of the two git calls that read the file is killed after this long, or after a quarter of the upload's time left
 * when that is less (upload.ts), so that a slow one, such as a partial clone that fetches from its remote, costs the
 * upload its section and not the whole run.
 */
export const CODEOWNERS_GIT_TIMEOUT_MS = 10_000;

const unusableLine = (reason: string) =>
  `pharn-guard: the CODEOWNERS file could not be used (${reason}), so the upload carries no rules`;

const sentLine = ({ rules, droppedRules, droppedLines, droppedOwners }: UploadCodeowners) =>
  `pharn-guard: the upload carries ${rules.length} CODEOWNERS rule(s); left out: ${droppedLines} line(s) that could not be used, ${droppedRules} rule(s) above such a line or over the limit, ${droppedOwners} owner(s) that could not be used`;

/**
 * Whether the event is a push of the repository's default branch, by the event's own payload. Anything missing or of
 * another shape means no. A tag named like the branch has another ref (`refs/tags/…`).
 */
export function isDefaultBranchPush({ eventName, payload }: ActionContext): boolean {
  const branch = payload.repository?.default_branch;
  return eventName === "push" && typeof branch === "string" && branch !== "" && payload.ref === `refs/heads/${branch}`;
}

/**
 * The rules of the CODEOWNERS file at `commit`, or undefined when there is no file or it could not be used. Logs one
 * line either way and never rejects: the upload goes on without the section, and the verdict never moves. Each git call
 * is killed after `gitTimeoutMs`.
 */
export async function gatherUploadCodeowners(
  deps: Pick<ActionDeps, "git" | "gitBatch" | "info">,
  commit: string,
  gitTimeoutMs: number,
): Promise<UploadCodeowners | undefined> {
  try {
    const git = (args: string[]) => deps.git(args, gitTimeoutMs);
    const gitBatch = (args: string[], input: string) => deps.gitBatch(args, input, gitTimeoutMs);
    const file = await readCodeownersAt({ git, gitBatch }, commit);
    if (!("text" in file)) {
      deps.info("absent" in file ? CODEOWNERS_ABSENT_LINE : unusableLine(file.unreadable));
      return undefined;
    }
    const section = buildUploadCodeowners(file.text);
    deps.info(sentLine(section));
    return section;
  } catch {
    deps.info(unusableLine("internal"));
    return undefined;
  }
}

/**
 * For a run with the input on: the reader the upload calls once it has its token, or undefined, with a line that says
 * why, when this run sends no rules. A push run with `pr-number` measures a pull request, so it sends none. The rules
 * come from the pushed commit (`context.sha`), never the working tree or `HEAD`.
 */
export function codeownersUpload(
  deps: Pick<ActionDeps, "context" | "git" | "gitBatch" | "info">,
  run: { choice: UploadChoice; prNumberRun: boolean },
): ((gitTimeoutMs: number) => Promise<UploadCodeowners | undefined>) | undefined {
  if (run.choice === "never") {
    deps.info(CODEOWNERS_UPLOAD_NEVER_LINE);
    return undefined;
  }
  if (run.prNumberRun || !isDefaultBranchPush(deps.context)) {
    deps.info(CODEOWNERS_NOT_DEFAULT_BRANCH_LINE);
    return undefined;
  }
  return (gitTimeoutMs) => gatherUploadCodeowners(deps, deps.context.sha, gitTimeoutMs);
}
