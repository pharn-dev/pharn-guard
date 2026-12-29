import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Report, ResolvedPolicy } from "@pharn-guard/core";
import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../../core/src/policy/types.js";
import { expectValidReport } from "../../core/test/schema.js";
import { harness } from "./harness.js";

// applyPolicy(), readPolicyFile() and run() are loaded inside the test body: the AC test is written before the org policy
// exists, so nothing the build adds may run while the file loads. readPolicyFile() reads a real temporary file.

const TEXT = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

/** Keys this item carries for later items and never applies. */
const CARRIED = {
  version: 1,
  setup: { forbidden_files: ["CLAUDE.local.md", ".claude/settings.local.json"] },
  flaky: { quarantine: true },
  agents: {
    labels: ["agent", "ai-generated"],
    protected_paths: [".github/workflows/**"],
    protected_paths_mode: "block",
    require_human_approval: false,
  },
  dependencies: { registries: ["npm", "pypi"], min_age_days: 30, min_weekly_downloads: 100 },
};
const REQUIRED = { version: 1, policy: { required: true } };

type Ok<T> = Extract<T, { ok: true }>;

// The documents are raw JSON objects handed straight to applyPolicy, so each is cast to the validated document type.
const file = (document: unknown): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document: document as PolicyDocument,
});

async function realReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

async function actionReport(policyFile?: unknown) {
  const { run } = await import("../src/run.js");
  const h = harness({ inputs: { threshold: "80" }, ...(policyFile === undefined ? {} : { policyFile }) });
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  if (text === undefined) throw new Error(`no report was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return report;
}

describe("policy keys this item does not apply", () => {
  it("AC-24: policy.required is not allowed and changes nothing; agents, dependencies, flaky and setup.forbidden_files are carried, not applied; applyPolicy is pure", async () => {
    const core = await import("@pharn-guard/core");
    const raw = { coverageFile: "coverage/lcov.info", threshold: "70", testIntegrity: "warn", exclude: ["src/**"] };
    const config = { coverage: { exclude: ["docs/**"] }, setup: { require: false } };
    // Typed as the ok result, which the next line asserts it is.
    const resolved = core.resolveInputs(config, raw, TEXT) as Ok<ReturnType<typeof core.resolveInputs>>;
    expect(resolved.ok).toBe(true);
    const layers = { resolved: resolved.inputs };

    const fileRequired = core.applyPolicy(layers, file(REQUIRED));
    expect(fileRequired.ignored).toEqual([{ setting: "policy.required", reason: "not-allowed" }]);
    expect(fileRequired.inputs).toEqual(resolved.inputs);

    // In a run it adds the one message that names it, and the rest of the report is the report without a policy.
    const none = await actionReport();
    const { policy, messages, ...rest } = await actionReport(REQUIRED);
    const { messages: noneMessages, ...noneRest } = none;
    expect(policy).toMatchObject({ source: "input", version: null, violations: [] });
    expect(messages.filter((m) => m.code === "POLICY_OVERRIDE_IGNORED")).toHaveLength(1);
    expect(messages.filter((m) => m.code !== "POLICY_OVERRIDE_IGNORED")).toEqual(noneMessages);
    expect({ ...rest, verdict: none.verdict }).toEqual(noneRest);

    // Re-pinned for dependency safety (A13, v0.8.0): `dependencies` is no longer only carried. It is applied into the
    // dependency settings (`resolveDependencySettings` reads them), and a policy file's `registries` would narrow what
    // is looked up, so it is not allowed; every other carried key is still carried, not applied.
    const carried = file(CARRIED);
    const first = core.applyPolicy(layers, carried);
    expect(first.ignored).toEqual([{ setting: "dependencies.registries", reason: "not-allowed" }]);
    expect(first.inputs).toEqual({
      ...resolved.inputs,
      dependencies: { policy: { minAgeDays: 30, minWeeklyDownloads: 100 } },
    });
    // Pure: the same arguments give deep-equal results, and the arguments are not changed.
    expect(core.applyPolicy(layers, carried)).toEqual(first);
    expect(layers.resolved).toEqual((core.resolveInputs(config, raw, TEXT) as typeof resolved).inputs);

    // The carried keys stay in the document the file reader returns.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-policy3-keys-")));
    try {
      mkdirSync(join(dir, "policy"));
      writeFileSync(join(dir, "policy/org.json"), JSON.stringify(CARRIED));
      const nodeIo = await import("../../node-io/src/index.js");
      const fromFile = (await nodeIo.readPolicyFile(
        { readFile: realReadFile, resolvePath: resolve, lstat: nodeIo.lstatPath },
        { root: dir, path: "policy/org.json", label: "the policy input" },
      )) as { source: string; document: unknown };
      expect(fromFile.source).toBe("file");
      expect(fromFile.document).toEqual(CARRIED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
