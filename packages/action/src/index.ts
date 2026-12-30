import { tmpdir } from "node:os";
import * as core from "@actions/core";
import * as github from "@actions/github";
import { createGitHubApi } from "./api.js";
import { createNodeIo } from "./node-io.js";
import { withRequestPolicy } from "./request-policy.js";
import { run } from "./run.js";
import { vendoredTypeScriptFailure } from "./vendored-typescript.js";

const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
// Built lazily: a run that needs no API call (comment: false, local diff) needs no token.
const api = createGitHubApi({
  token: core.getInput("github-token"),
  repo: () => github.context.repo,
  // Every request gets a 30 s timeout and at most one retry (request-policy.ts).
  getOctokit: withRequestPolicy((token) => github.getOctokit(token), { log: core.info }),
});

await run({
  getInput: (name) => core.getInput(name),
  context: github.context as never,
  workspace,
  tempDir: process.env.RUNNER_TEMP ?? tmpdir(),
  api,
  ...createNodeIo(workspace),
  info: core.info,
  notice: core.notice,
  warning: core.warning,
  setOutput: core.setOutput,
  setFailed: core.setFailed,
  // The registry lookups of dependency safety, mode lookup only (registry-lookup.ts).
  fetch: (input, init) => fetch(input, init),
  now: () => new Date(),
  // The wait before a push run asks again for its commit's pull request (landed-pull-request.ts).
  sleep: (ms) => new Promise<void>((done) => setTimeout(done, ms)),
  // The vendored TypeScript parser, loaded on the first parse of a test file: a failed load fails the step (run.ts).
  parserLoadFailure: vendoredTypeScriptFailure,
});
