import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../src/config.js";
import { resolveDependencySettings } from "../src/dependencies/settings.js";
import { type InputErrorText, resolveInputs } from "../src/inputs.js";
import { applyPolicy } from "../src/policy/apply.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { validatePolicy } from "../src/policy/validate.js";

// A13 (dependency safety): who decides the mode and the minimums. The input is the trusted base; .pharn/ci.yml and a
// policy file are carried by the pull request and may only tighten. Lookups send package
// names to a third party, so they are opt-in and `never` stays the workflow's choice against anything the PR carries.

const TEXT: InputErrorText = {
  coverageFormat: (v) => `bad format ${v}`,
  threshold: "threshold",
  exclude: "exclude",
  coverageRoot: "coverage-root",
  dependencies: "dependencies",
  noCoverageFile: "no coverage file",
};

const filePolicy = (dependencies: object): ResolvedPolicy => ({
  source: "file",
  path: ".github/pharn-policy.json",
  document: { version: 1, dependencies },
});

describe("resolveDependencySettings", () => {
  it("defaults to auto, 30 days and 100 downloads", () => {
    expect(resolveDependencySettings()).toEqual({
      mode: "auto",
      minAgeDays: 30,
      minWeeklyDownloads: 100,
    });
  });

  it("lets the config turn lookups on over auto but never over never, and only raise the minimums", () => {
    expect(resolveDependencySettings({ config: { lookup: true } }).mode).toBe("lookup");
    expect(resolveDependencySettings({ input: "never", config: { lookup: true } }).mode).toBe("never");
    expect(resolveDependencySettings({ input: "lookup", config: { lookup: false } }).mode).toBe("lookup");
    const lowered = resolveDependencySettings({ config: { minAgeDays: 7, minWeeklyDownloads: 1 } });
    expect([lowered.minAgeDays, lowered.minWeeklyDownloads]).toEqual([30, 100]);
    const raised = resolveDependencySettings({ config: { minAgeDays: 90, minWeeklyDownloads: 1000 } });
    expect([raised.minAgeDays, raised.minWeeklyDownloads]).toEqual([90, 1000]);
  });

  it("treats a policy file like the config: it may raise, never require over never", () => {
    expect(resolveDependencySettings({ input: "never", policy: { lookup: true } }).mode).toBe("never");
    expect(resolveDependencySettings({ policy: { lookup: true } }).mode).toBe("lookup");
    expect(resolveDependencySettings({ input: "lookup", policy: { lookup: false } }).mode).toBe("lookup");
    const lowered = resolveDependencySettings({ policy: { minAgeDays: 1, minWeeklyDownloads: 1 } });
    expect([lowered.minAgeDays, lowered.minWeeklyDownloads]).toEqual([30, 100]);
    const raised = resolveDependencySettings({ config: { minAgeDays: 60 }, policy: { minAgeDays: 90 } });
    expect(raised.minAgeDays).toBe(90);
  });
});

describe("the config and the inputs", () => {
  it("reads dependencies.lookup and the two minimums from .pharn/ci.yml", () => {
    expect(parseConfig("dependencies:\n  lookup: true\n  min_age_days: 60\n  min_weekly_downloads: 500\n")).toEqual({
      dependencies: { lookup: true, minAgeDays: 60, minWeeklyDownloads: 500 },
    });
    for (const [text, message] of [
      ["dependencies:\n  lookup: yes\n", '"dependencies.lookup" must be true or false'],
      ["dependencies:\n  min_age_days: 1e2\n", '"dependencies.min_age_days" must be a whole number between 0 and 3650'],
      [
        "dependencies:\n  min_age_days: 3651\n",
        '"dependencies.min_age_days" must be a whole number between 0 and 3650',
      ],
      ["dependencies:\n  min_weekly_downloads: -1\n", '"dependencies.min_weekly_downloads" must be a whole number'],
      ["dependencies:\n  registries: [npm]\n", "lists are not supported"],
      ["dependencies:\n  hosts: x\n", 'unknown key "dependencies.hosts"'],
      ["dependencies: 3\n", '"dependencies" must be a mapping'],
    ] as const) {
      expect(() => parseConfig(text), text).toThrow(ConfigError);
      expect(() => parseConfig(text), text).toThrow(message);
    }
  });

  it("validates the dependencies input and keeps the layers only when one is given", () => {
    const raw = { coverageFile: "coverage/lcov.info" };
    const none = resolveInputs({}, raw, TEXT);
    expect(none.ok && "dependencies" in none.inputs).toBe(false);
    const given = resolveInputs({ dependencies: { lookup: true } }, { ...raw, dependencies: " never " }, TEXT);
    expect(given.ok && given.inputs.dependencies).toEqual({ input: "never", config: { lookup: true } });
    const bad = resolveInputs({}, { ...raw, dependencies: "always" }, TEXT);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.errors[0].message).toBe('dependencies must be one of: auto, lookup, never (got "always")');
    expect(!bad.ok && bad.errors[0].input).toBe("dependencies");
  });
});

describe("the org policy", () => {
  it("validates dependencies.lookup", () => {
    expect(validatePolicy({ version: 1, dependencies: { lookup: true, min_age_days: 14 } }).ok).toBe(true);
    expect(validatePolicy({ version: 1, dependencies: { lookup: "yes" } }).ok).toBe(false);
  });

  it("carries the policy's dependencies into the settings, and never over a never input", () => {
    const layers = {
      resolved: {
        coverageFile: { path: "c", fromConfig: false },
        coverageFormat: "auto" as const,
        threshold: null,
        exclude: [],
        coverageRoot: undefined,
        requireAgentSetup: false,
        dependencies: { input: "never" as const },
      },
    };
    const file = applyPolicy(layers, filePolicy({ lookup: true, registries: ["npm"], min_age_days: 14 }));
    expect(file.inputs.dependencies).toEqual({ input: "never", policy: { lookup: true, minAgeDays: 14 } });
    expect(file.ignored).toEqual([{ setting: "dependencies.registries", reason: "not-allowed" }]);
    expect(resolveDependencySettings(file.inputs.dependencies).mode).toBe("never");
  });
});

describe("the allowed registry hosts", () => {
  const layersWith = (hosts: string[]) => ({
    resolved: {
      coverageFile: { path: "c", fromConfig: false },
      coverageFormat: "auto" as const,
      threshold: null,
      exclude: [],
      coverageRoot: undefined,
      requireAgentSetup: false,
      dependencies: { allowedHosts: hosts },
    },
  });

  it("is absent from the resolved settings unless a host is given, lower-cased and de-duplicated", () => {
    expect(resolveDependencySettings()).not.toHaveProperty("allowedHosts");
    expect(resolveDependencySettings({ allowedHosts: [] })).not.toHaveProperty("allowedHosts");
    expect(resolveDependencySettings({ allowedHosts: ["A.example", "a.example", "b.example"] }).allowedHosts).toEqual([
      "a.example",
      "b.example",
    ]);
  });

  // CORE-123: a policy file's record has no layer (it was "policy-file").
  it("records a policy file's list by setting only, and never applies it", () => {
    const layers = layersWith(["a.example", "b.example"]);
    const file = applyPolicy(layers, filePolicy({ allowed_hosts: ["c.example"] }));
    expect(file.ignored).toEqual([{ setting: "dependencies.allowed_hosts", reason: "not-allowed" }]);
    expect(resolveDependencySettings(file.inputs.dependencies).allowedHosts).toEqual(["a.example", "b.example"]);
    expect(applyPolicy(layers, filePolicy({ allowed_hosts: [] })).ignored).toEqual([]);
  });

  it("refuses dependencies.allowed_hosts in .pharn/ci.yml and a bad input entry, naming the input", () => {
    expect(() => parseConfig("dependencies:\n  allowed_hosts: [a.example]\n")).toThrow(/dependency-allowed-hosts/);
    expect(() => parseConfig("dependencies:\n  allowed_hosts:\n")).toThrow(ConfigError);
    const bad = resolveInputs(
      {},
      { coverageFile: "c", dependencyAllowedHosts: ["a.example", "https://b.example/x"] },
      { ...TEXT, dependencyAllowedHosts: "dependency-allowed-hosts" },
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors[0].input).toBe("dependencyAllowedHosts");
      expect(bad.errors[0].message).toContain("entry 2");
      expect(bad.errors[0].message).not.toContain("b.example");
    }
    const ok = resolveInputs({}, { coverageFile: "c", dependencyAllowedHosts: [" A.example ", ""] }, TEXT);
    expect(ok.ok && ok.inputs.dependencies).toEqual({ allowedHosts: ["a.example"] });
  });
});
