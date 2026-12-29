import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Message } from "../../core/src/report.js";
import { VERSION } from "../../core/src/version.js";
import { expectValidReport } from "../../core/test/schema.js";
import { type HarnessOptions, harness } from "./harness.js";

// The `policy` input. run() is loaded inside each test body; the Action runs against the in-memory harness, whose fetch
// fails, and every request is recorded. The values and inputs of the closed pharn.dev app are no-hosted-app.test.ts.

const ROOT = new URL("../../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), "utf8");

/** fixtures/golden/report.json as the Action reports it (the package VERSION). */
function goldenReport() {
  const golden = JSON.parse(read("fixtures/golden/report.json"));
  return { ...golden, tool: { ...golden.tool, version: VERSION } };
}

async function inputRun(inputs: Record<string, string>, options: Omit<HarnessOptions, "inputs"> = {}) {
  const { run } = await import("../src/run.js");
  const h = harness({ ...options, inputs: { threshold: "80", ...inputs } });
  const calls: string[] = [];
  h.deps.fetch = async (url) => {
    calls.push(url);
    throw new Error("no request was expected");
  };
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  return { h, report: text === undefined ? undefined : JSON.parse(text), calls };
}

describe("the policy input", { timeout: 60_000 }, () => {
  it("AC-12: a policy value outside never and file:<path> fails with one fixed message; never and no value give the golden report", async () => {
    const messages = new Set<string>();
    for (const value of ["yes", "Auto", "FILE:x.json", "file", "requried", "off", "Never"]) {
      const r = await inputRun({ policy: value });
      expect(r.h.failed, value).toHaveLength(1);
      const failure = r.h.failed[0] as string;
      for (const form of ["never", "file:<path>"]) expect(failure, value).toContain(form);
      expect(r.calls, value).toEqual([]);
      expect(r.report, value).toBeUndefined();
      messages.add(failure);
    }
    // One fixed message, whatever the value: it never echoes it.
    expect([...messages]).toHaveLength(1);
    const [fixed] = [...messages] as [string];
    for (const value of ["yes", "Auto", "FILE:x.json", "requried"]) expect(fixed).not.toContain(value);

    for (const inputs of [{ policy: "never" }, { policy: "" }, {}]) {
      const never = await inputRun(inputs);
      expect(never.calls).toEqual([]);
      expect(never.h.notices).toEqual([]);
      expectValidReport(never.report);
      expect(never.report).toEqual(goldenReport());
      expect(never.h.failed.filter((m) => !m.includes("below the threshold"))).toEqual([]);
      expect((never.report.messages as Message[]).filter((m) => m.code.startsWith("POLICY_"))).toEqual([]);
    }
  });

  it("a file: policy with an unknown key fails the step and names the key", async () => {
    const document = { version: 1, test_integrity: { signals: { TI18: "warn" } } };
    const r = await inputRun({}, { policyFile: document });
    expect(r.report).toBeUndefined();
    expect(r.h.failed).toHaveLength(1);
    expect(r.h.failed[0]).toContain("is not a valid policy document");
    expect(r.h.failed[0]).toContain("/test_integrity/signals/TI18: is not a known key");
  });
});
