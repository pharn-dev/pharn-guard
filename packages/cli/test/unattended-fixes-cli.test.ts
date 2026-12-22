import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { EXIT_OK, main } from "../src/main.js";
import { nodeDeps } from "../src/nodeDeps.js";
import { fixture } from "./fake-deps.js";

// CORE-481 in the CLI: only an app policy turns `agents.unattended_fixes` on, so under --policy-file the key is named as
// not applied, and nothing is asked of pharn.dev.

let root: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-unattended-cli-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "policy.json"), fixture("unattended-fixes/policy.json"));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(root, "a.ts"), "export const a = 2;\n");
  git("commit", "-q", "-a", "-m", "Fix\n\nPharn-Incident: INC-1\nPharn-Fix-Task: ft_1");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

it.each([[[]], [["--agent-pr"]]])(
  "names the key as not applied, with no violation and no request: %j",
  async (args) => {
    const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const deps = nodeDeps(root);
    let out = "";
    deps.stdout = (text) => {
      out += text;
    };
    const code = await main(
      ["check", "--base", "main", "--format", "json", "--policy-file", "policy.json", ...args],
      deps,
    );
    expect(request).not.toHaveBeenCalled();
    request.mockRestore();
    expect(code).toBe(EXIT_OK);
    const report = JSON.parse(out) as Report;
    expectValidReport(report);
    expect(report.policy?.violations).toEqual([]);
    expect(report.spec).toBeUndefined();
    const ignored = report.messages.filter((m) => m.code === "POLICY_OVERRIDE_IGNORED");
    expect(ignored.map((m) => m.level)).toEqual(["warn"]);
    expect(ignored[0]?.text).toContain("agents.unattended_fixes");
  },
  60_000,
);
