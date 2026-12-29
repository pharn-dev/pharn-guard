import { describe, expect, it } from "vitest";

import { parseConfig } from "../src/config.js";
import { type InputErrorText, type RawInputs, resolveInputs } from "../src/inputs.js";
import { fixture } from "./helpers.js";

// The product rule "workflow inputs beat .pharn/ci.yml, and ci.yml may only tighten", for coverage.threshold and
// setup.require: the PR-carried config can raise the input's threshold and turn the setup requirement on, never lower
// the one or turn off the other. inputs/ci.yml sets threshold 80 and setup.require true; ci-require-false.yml sets
// setup.require false and no threshold.

const TEXT: InputErrorText = {
  coverageFormat: (value) => `bad format "${value}"`,
  threshold: "THRESHOLD",
  exclude: "EXCLUDE",
  coverageRoot: "ROOT",
  noCoverageFile: "no coverage file",
};

const STRICT = parseConfig(fixture("inputs/ci.yml"));
const REQUIRE_FALSE = parseConfig(fixture("require-agent-setup/ci-require-false.yml"));

function resolved(config: typeof STRICT, raw: RawInputs) {
  const result = resolveInputs(config, { coverageFile: "coverage/lcov.info", ...raw }, TEXT);
  if (!result.ok) throw new Error(result.errors.map((e) => e.message).join("; "));
  return result.inputs;
}

describe("resolveInputs: .pharn/ci.yml may only tighten the threshold and setup.require", () => {
  it("takes the larger threshold when both are given, the given one when only one is, and none when neither is", () => {
    const cases: Array<[string, typeof STRICT, string | undefined, number | null]> = [
      ["input 50 under config 80: the config's", STRICT, "50", 80],
      ["input 90 over config 80: the input's", STRICT, "90", 90],
      ["input 80 equal to config 80", STRICT, "80", 80],
      ["only the input", {}, "65.5", 65.5],
      ["only the config", STRICT, undefined, 80],
      ["neither", {}, undefined, null],
    ];
    for (const [name, config, threshold, expected] of cases) {
      expect(resolved(config, threshold === undefined ? {} : { threshold }).threshold, name).toBe(expected);
    }
  });

  it("turns the setup requirement on when the input or the config says true; an input false no longer turns off a config true", () => {
    const cases: Array<[string, typeof STRICT, boolean | undefined, boolean]> = [
      ["input false, config true", STRICT, false, true],
      ["input true, config false", REQUIRE_FALSE, true, true],
      ["input false, config false", REQUIRE_FALSE, false, false],
      ["input absent, config true", STRICT, undefined, true],
      ["input absent, config false", REQUIRE_FALSE, undefined, false],
      ["input true, no config", {}, true, true],
      ["input false, no config", {}, false, false],
      ["neither", {}, undefined, false],
    ];
    for (const [name, config, requireAgentSetup, expected] of cases) {
      const raw = requireAgentSetup === undefined ? {} : { requireAgentSetup };
      expect(resolved(config, raw).requireAgentSetup, name).toBe(expected);
    }
  });

  it("still lets the input replace the config's coverage file and format", () => {
    const inputs = resolved(STRICT, { coverageFile: "lcov.info", coverageFormat: "lcov", threshold: "50" });
    expect(inputs.coverageFile).toEqual({ path: "lcov.info", fromConfig: false });
    expect(inputs.coverageFormat).toBe("lcov");
    expect(inputs.threshold).toBe(80);
  });
});
