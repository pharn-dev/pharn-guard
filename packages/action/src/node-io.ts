import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import * as core from "@actions/core";
import {
  GIT_TIMEOUT_MS,
  listDir,
  lstatPath,
  readFile,
  readFileStream,
  runGit,
  runGitBatch,
  streamGit,
} from "@pharn-guard/node-io";
import type { ActionDeps } from "./run.js";

export { GIT_TIMEOUT_MS };

/** The runner's file, git and summary access, as run() takes it. `workspace` is the git working directory. */
export function createNodeIo(
  workspace: string,
  opts: { gitTimeoutMs?: number } = {},
): Pick<
  ActionDeps,
  | "git"
  | "gitStream"
  | "gitBatch"
  | "readFile"
  | "readFileStream"
  | "listDir"
  | "lstat"
  | "writeFile"
  | "resolvePath"
  | "writeSummary"
> {
  const timeout = opts.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  /** A call's own limit can only be shorter. At least 1 ms, since 0 would be no limit. */
  const limit = (timeoutMs = timeout) => Math.max(1, Math.min(timeoutMs, timeout));
  return {
    gitBatch: (args, input, timeoutMs) => runGitBatch(workspace, args, input, limit(timeoutMs)),
    gitStream: (args) => streamGit(workspace, args, timeout),
    readFileStream,
    git: (args, timeoutMs) => runGit(workspace, args, limit(timeoutMs)),
    readFile,
    listDir,
    lstat: lstatPath,
    writeFile: async (path, text) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    },
    resolvePath: (...segments) => resolve(...segments),
    writeSummary: async (markdown) => {
      await core.summary.addRaw(markdown).write();
    },
  };
}
