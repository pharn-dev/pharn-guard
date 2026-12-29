import { describe, expect, it } from "vitest";
import type { PharnConfig } from "../src/config.js";
import type { RawInputs } from "../src/inputs.js";
import type { PolicyApplication, PolicyLayers } from "../src/policy/apply.js";
import type { IgnoredSetting, ResolvedPolicy } from "../src/policy/resolved.js";
import type { PolicyDocument } from "../src/policy/types.js";
import type { Message } from "../src/report.js";
import type { AgentTool } from "../src/setup/summary.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// applyPolicy(), check() and resolveInputs() are loaded inside each test body: the AC tests are written before the
// policy precedence exists, so nothing the build adds may run while the file loads. The layers are built the way the
// adapters build them: a PharnConfig, the raw inputs, and resolveInputs() over both. A policy is passed as a
// ResolvedPolicy of source "file" (the document the pull request carries).

// CORE-123 (R5.6): POLICY_OVERRIDE_IGNORED names the setting and no layer.
const LAYER_WORD = /\((?:input|config|policy-file)\)/;

const REPO_ROOT = "/home/runner/work/demo/demo";
const TEXT = {
  coverageFormat: () => "unsupported coverage format",
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage root",
  noCoverageFile: "no coverage file",
};

type Document = Omit<PolicyDocument, "version">;
const file = (document: Document): ResolvedPolicy => ({
  source: "file",
  path: "policy/org.json",
  document: { version: 1, ...document },
});
type Policy = ResolvedPolicy;
type Application = PolicyApplication;

async function layersFor(config: PharnConfig, raw: Partial<RawInputs>): Promise<PolicyLayers> {
  const { resolveInputs } = await import("@pharn-guard/core");
  const fullRaw = { coverageFile: "coverage/lcov.info", ...raw };
  const result = resolveInputs(config, fullRaw, TEXT);
  if (!result.ok) throw new Error(`the layers do not resolve: ${result.errors.map((e) => e.message).join("; ")}`);
  return { resolved: result.inputs };
}

async function apply(layers: PolicyLayers, policy: Policy): Promise<Application> {
  const { applyPolicy } = await import("@pharn-guard/core");
  return applyPolicy(layers, policy);
}

/** check() on the golden inputs with an application's threshold and exclusions, its policy and ignored list. */
async function checkWith(application: Application, policy: Policy) {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: { text: fixture("golden/pr.diff") },
    repoRoot: REPO_ROOT,
    threshold: application.inputs.threshold,
    repoFiles: fixture("golden/files.txt").trim().split("\n"),
    exclude: application.inputs.exclude,
    policy,
    policyIgnored: application.ignored,
  });
  expectValidReport(report);
  return report;
}

const overrideMessages = (report: { messages: Message[] }) =>
  report.messages.filter((m) => m.code === "POLICY_OVERRIDE_IGNORED");

describe("applyPolicy: the coverage and setup keys", () => {
  it("AC-17: coverage.threshold is the max of the policy and the given values; a value below today's is recorded with both numbers", async () => {
    const cases: Array<[string, PharnConfig, Partial<RawInputs>, Policy, number, IgnoredSetting[], string?]> = [
      ["file 80, nothing given", {}, {}, file({ coverage: { threshold: 80 } }), 80, []],
      ["file 80 over config 70", { coverage: { threshold: 70 } }, {}, file({ coverage: { threshold: 80 } }), 80, []],
      ["file 80 over input 70", {}, { threshold: "70" }, file({ coverage: { threshold: 80 } }), 80, []],
      [
        "file 60 under input 70",
        {},
        { threshold: "70" },
        file({ coverage: { threshold: 60 } }),
        70,
        [{ setting: "coverage.threshold", reason: "looser", given: 60, applied: 70 }],
        "coverage.threshold 60 → 70",
      ],
    ];
    for (const [name, config, raw, policy, threshold, ignored, text] of cases) {
      const application = await apply(await layersFor(config, raw), policy);
      expect(application.inputs.threshold, name).toBe(threshold);
      expect(application.ignored, name).toEqual(ignored);

      const messages = overrideMessages(await checkWith(application, policy));
      expect(messages, name).toHaveLength(ignored.length === 0 ? 0 : 1);
      if (text !== undefined) {
        expect(messages[0]?.level, name).toBe("warn");
        expect(messages[0]?.text, name).toContain(text);
        expect(messages[0]?.text, name).not.toMatch(LAYER_WORD);
      }
    }
  });

  it("AC-18: a policy file can never add exclusions; no record carries numbers and no message quotes a pattern", async () => {
    const config = { coverage: { exclude: ["docs/**"] } };
    const cases: Array<[string, PharnConfig, Partial<RawInputs>, Policy, IgnoredSetting[]]> = [
      [
        "file src/**",
        config,
        {},
        file({ coverage: { exclude: ["src/**"] } }),
        [{ setting: "coverage.exclude", reason: "not-allowed" }],
      ],
      ["file []", config, {}, file({ coverage: { exclude: [] } }), []],
    ];
    for (const [name, cfg, raw, policy, ignored] of cases) {
      const layers = await layersFor(cfg, raw);
      const application = await apply(layers, policy);
      expect(application.inputs.exclude, name).toEqual(layers.resolved.exclude);
      expect(application.ignored, name).toEqual(ignored);
      for (const record of application.ignored) {
        expect("given" in record, name).toBe(false);
        expect("applied" in record, name).toBe(false);
      }
      const messages = overrideMessages(await checkWith(application, policy));
      expect(messages, name).toHaveLength(ignored.length === 0 ? 0 : 1);
      for (const message of messages) {
        for (const pattern of ["gen/**", "src/**", "docs/**"]) expect(message.text, name).not.toContain(pattern);
        if (ignored.length > 0) expect(message.text, name).toContain("coverage.exclude");
      }
    }
  });

  it("AC-19: a policy file's coverage.root is never applied; no message quotes a root", async () => {
    for (const root of ["pkg", null]) {
      const name = `file ${root}`;
      const policy = file({ coverage: { root } });
      const layers = await layersFor({}, { coverageRoot: "other" });
      const application = await apply(layers, policy);
      expect(application.inputs.coverageRoot, name).toBe("other");
      expect(application.ignored, name).toEqual([{ setting: "coverage.root", reason: "not-allowed" }]);
      const messages = overrideMessages(await checkWith(application, policy));
      expect(messages, name).toHaveLength(1);
      for (const message of messages) {
        expect(message.text, name).toContain("coverage.root");
        expect(message.text, name).not.toMatch(/\bpkg\b/);
        expect(message.text, name).not.toMatch(/\bother\b/);
      }
    }
  });

  it("AC-20: setup.require true wins over any lower false; setup.expect is the union of every layer, lower layers first", async () => {
    const requireCases: Array<[string, PharnConfig, Partial<RawInputs>, Policy, IgnoredSetting[]]> = [
      ["file true over an input false", {}, { requireAgentSetup: false }, file({ setup: { require: true } }), []],
      ["file true over a config false", { setup: { require: false } }, {}, file({ setup: { require: true } }), []],
      ["file true, nothing given", {}, {}, file({ setup: { require: true } }), []],
      [
        "file false under input true",
        {},
        { requireAgentSetup: true },
        file({ setup: { require: false } }),
        [{ setting: "setup.require", reason: "looser" }],
      ],
    ];
    for (const [name, cfg, raw, policy, ignored] of requireCases) {
      const application = await apply(await layersFor(cfg, raw), policy);
      expect(application.inputs.requireAgentSetup, name).toBe(true);
      expect(application.ignored, name).toEqual(ignored);
    }

    // `claude` is not a tool name resolveInputs accepts; applyPolicy unions names as given, so the layers are set
    // here by hand: the config's tools first, then the input's, as resolveInputs orders them.
    // Not an AgentTool on purpose (see above): the cast lets the hand-set layers carry it.
    const CLAUDE = "claude" as unknown as AgentTool;
    const lower = await layersFor({}, {});
    const handExpect = await apply(
      {
        resolved: { ...lower.resolved, expectAgentSetup: [CLAUDE, "cursor"] },
      },
      file({ setup: { expect: [CLAUDE, "copilot"] } }),
    );
    expect(handExpect.inputs.expectAgentSetup).toEqual(["claude", "cursor", "copilot"]);
    expect(handExpect.ignored).toEqual([]);

    const fileExpect = await apply(
      await layersFor({}, { expectAgentSetup: ["cursor"] }),
      file({ setup: { expect: ["codex"] } }),
    );
    expect(fileExpect.inputs.expectAgentSetup).toEqual(["cursor", "codex"]);
    expect(fileExpect.ignored.filter((r) => r.setting === "setup.expect")).toEqual([]);
    expect(fileExpect.ignored).toEqual([]);
  });
});
