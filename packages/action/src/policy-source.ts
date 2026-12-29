import type { ResolvedPolicy } from "@pharn-guard/core";
import { readPolicyFile } from "@pharn-guard/node-io";
import type { PolicyChoice } from "./policy-input.js";
import type { ActionDeps } from "./run.js";

/**
 * The org policy the `policy` input asks for: nothing for `never`, or the document of a `file:` path, read inside the
 * workspace. A `file:` problem throws, which fails the step.
 */
export async function obtainPolicy(
  deps: Pick<ActionDeps, "readFile" | "resolvePath" | "lstat" | "workspace">,
  choice: PolicyChoice,
): Promise<ResolvedPolicy | undefined> {
  if (choice.kind === "never") return undefined;
  return readPolicyFile(
    { readFile: deps.readFile, resolvePath: deps.resolvePath, lstat: deps.lstat },
    { root: deps.workspace, path: choice.path, label: "the policy input" },
  );
}
