import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import { scanInjection } from "../src/injection/scan.js";
import type { ResolvedPolicy } from "../src/policy/resolved.js";
import { agentConfigSecretPaths } from "../src/secrets/scan.js";
import { findSecretSpans } from "../src/secrets/spans.js";
import { agentInstructionPaths } from "../src/setup/instructions.js";
import { classifySetupPath, isPlaceholderName, scanAgentSetup } from "../src/setup/scan.js";
import { staleSettingsPaths } from "../src/setup/stale.js";
import { hookShellWords } from "../src/setup/staleHooks.js";
import { summarizeAgentSetup } from "../src/setup/summary.js";
import { fixture } from "./helpers.js";
import { injectionFixture, parseForInjection } from "./injection-fixture.js";
import { expectValidReport, validateReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-826: Codex project files are setup kinds: hooks (`.codex/hooks.json`), agents (`.codex/agents/*.toml`),
// rules (`.codex/rules/*.rules`), skills (`.agents/skills/**`) and `AGENTS.override.md`. Every report is validated
// against `schema/report.v2.json`. No real secret is committed in this file or in its fixture template.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const V1_SCHEMA_SHA256 = "c6cfd5b5afeada776fa89028f5ef29e06427d0e32529420184474e52ca77c731";
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function syntheticOpenAiKey(seed: number): string {
  let body = "";
  for (let i = 0; i < 30; i++) body += ALPHABET[(seed + i * 7) % ALPHABET.length];
  return `sk-${"proj"}-${body}`;
}

const MINIMAL_LCOV = "SF:src/index.ts\nDA:1,1\nend_of_record\n";
const modified = (path: string): DiffFile => ({ path, oldPath: path, status: "modified", addedLines: [1] });

describe("Codex project setup kinds (CORE-826)", () => {
  it("AC-1: each new kind matches its real-file paths and rejects near misses", () => {
    const cases: Record<string, string | null> = {
      // codex-hooks (any directory: Codex loads every trusted `.codex` folder from the root to the working directory)
      ".codex/hooks.json": "codex-hooks",
      "packages/web/.codex/hooks.json": "codex-hooks",
      ".codex/hooks.json.example": null,
      ".codex/hooks.toml": null,
      ".codex/hooks/pre.sh": null,
      "x.codex/hooks.json": null,
      "node_modules/pkg/.codex/hooks.json": null,

      // codex-agent (*.toml under .codex/agents/, any directory)
      ".codex/agents/reviewer.toml": "codex-agent",
      "packages/web/.codex/agents/sub/auditor.toml": "codex-agent",
      ".codex/agents/notes.md": null,
      ".codex/agents/.toml": null,
      ".codex/agents/.hidden.toml": null,
      ".codex/agents/README.md": null,
      ".codex/agent/reviewer.toml": null,
      "node_modules/pkg/.codex/agents/reviewer.toml": null,

      // codex-rule (*.rules under .codex/rules/, any directory)
      ".codex/rules/default.rules": "codex-rule",
      "packages/web/.codex/rules/git.rules": "codex-rule",
      ".codex/rules/notes.md": null,
      ".codex/rules/.rules": null,
      ".codex/rules/.hidden.rules": null,
      ".codex/rules/README.md": null,
      ".codex/rule/default.rules": null,
      "node_modules/pkg/.codex/rules/default.rules": null,

      // agents-skill (files under .agents/skills/, any directory; never other .agents/ files)
      ".agents/skills/release/SKILL.md": "agents-skill",
      ".agents/skills/release/scripts/run.mjs": "agents-skill",
      "packages/web/.agents/skills/lint/SKILL.md": "agents-skill",
      ".agents/skills/release/AGENTS.override.md": "agents-skill",
      ".agents/README.md": null,
      ".agents/config.json": null,
      ".agents/agents/reviewer.md": null,
      ".agents/skills/.gitkeep": null,
      ".agents/skills/release/README.md": null,
      "node_modules/pkg/.agents/skills/a/SKILL.md": null,

      // agents-override-md (AGENTS.override.md, any directory)
      "AGENTS.override.md": "agents-override-md",
      "packages/web/AGENTS.override.md": "agents-override-md",
      "agents.override.md": null,
      "AGENTS.override.md.bak": null,
      "AGENTS.override.txt": null,
      "MY_AGENTS.override.md": null,
    };

    const actual = Object.fromEntries(Object.keys(cases).map((path) => [path, classifySetupPath(path)]));
    expect(actual).toEqual(cases);

    for (const kind of ["codex-hooks", "codex-agent", "codex-rule", "agents-skill", "agents-override-md"] as const) {
      expect(summarizeAgentSetup([{ path: "x", kind }]).tools, kind).toEqual(["codex"]);
    }
  });

  it("AC-2a: reports a secret in a Codex hook, agent and rule file through check()", () => {
    const template = fixture("secrets/codex-hooks.json.tmpl");
    expect(findSecretSpans(template), "committed template holds no secret").toEqual([]);

    const key = syntheticOpenAiKey(5);
    const hooksText = template.replace("{{S03}}", key);
    const agentText = `name = "reviewer"\napi_key = "${syntheticOpenAiKey(9)}"\n`;
    const ruleText = `prefix_rule(pattern=["curl", "${syntheticOpenAiKey(13)}"], decision="allow")\n`;
    const nestedHooksText = template.replace("{{S03}}", syntheticOpenAiKey(17));
    const repoFiles = [
      ".codex/hooks.json",
      ".codex/agents/reviewer.toml",
      ".codex/rules/default.rules",
      "packages/web/.codex/hooks.json",
      "src/index.ts",
    ];
    expect(agentConfigSecretPaths(scanAgentSetup(repoFiles))).toEqual([
      ".codex/agents/reviewer.toml",
      ".codex/hooks.json",
      ".codex/rules/default.rules",
      "packages/web/.codex/hooks.json",
    ]);

    const report = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("src/index.ts")] },
      threshold: null,
      repoFiles,
      agentConfigSources: {
        files: [
          { path: ".codex/agents/reviewer.toml", text: agentText },
          { path: ".codex/hooks.json", text: hooksText },
          { path: ".codex/rules/default.rules", text: ruleText },
          { path: "packages/web/.codex/hooks.json", text: nestedHooksText },
        ],
        dropped: [],
      },
    });
    expectValidReport(report);
    expect(report.verdict).toBe("fail");
    const secretMessage = report.messages.find((m) => m.code === "AGENT_CONFIG_SECRET_S03");
    expect(secretMessage?.level).toBe("error");
    expect(secretMessage?.text).toContain("`.codex/hooks.json` line 9");
    expect(secretMessage?.text).toContain("`.codex/agents/reviewer.toml` line 2");
    expect(secretMessage?.text).toContain("`.codex/rules/default.rules` line 1");
    expect(secretMessage?.text).toContain("`packages/web/.codex/hooks.json` line 9");
    expect(secretMessage?.text).not.toContain(key);
  });

  it("AC-2b: reports hidden instructions, encoded runs and vendored copies in Codex skills and the other new kinds", () => {
    const triggerDiff = injectionFixture("codex-setup-trigger.diff.txt");
    const found = scanInjection(parseForInjection(triggerDiff)).findings;
    const byPath: Record<string, string[]> = {};
    for (const f of found) {
      const list = byPath[f.path] ?? [];
      if (!list.includes(f.id)) list.push(f.id);
      byPath[f.path] = list;
    }
    expect(byPath).toEqual({
      ".agents/skills/demo/SKILL.md": ["PI02", "PI04"],
      ".codex/agents/reviewer.toml": ["PI04"],
      ".codex/hooks.json": ["PI04"],
      ".codex/rules/default.rules": ["PI04"],
      "AGENTS.override.md": ["PI02", "PI04"],
      "packages/web/.codex/hooks.json": ["PI04"],
      "vendor/x/.agents/skills/demo/SKILL.md": ["PI05"],
      "vendor/x/.codex/agents/reviewer.toml": ["PI05"],
      "vendor/x/.codex/hooks.json": ["PI05"],
      "vendor/x/.codex/rules/default.rules": ["PI05"],
      "vendor/x/AGENTS.override.md": ["PI05"],
    });

    const cleanDiff = injectionFixture("codex-setup-clean.diff.txt");
    expect(scanInjection(parseForInjection(cleanDiff)).findings).toEqual([]);

    const report = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { text: triggerDiff },
      threshold: null,
      repoFiles: [".agents/skills/demo/SKILL.md", "src/index.ts"],
    });
    expectValidReport(report);
    expect(report.messages.map((m) => m.code)).toEqual(
      expect.arrayContaining(["INJECTION_PI02", "INJECTION_PI04", "INJECTION_PI05"]),
    );
  });

  it("AC-3: the inventory of this repository lists its tracked files under .agents/skills/", () => {
    const repoFiles = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
    const trackedSkillFiles = repoFiles.filter(
      (p) => p.startsWith(".agents/skills/") && !isPlaceholderName(p.slice(p.lastIndexOf("/") + 1)),
    );
    expect(trackedSkillFiles.length).toBeGreaterThan(0);

    const inventory = scanAgentSetup(repoFiles);
    const listedSkills = inventory.files.filter((f) => f.kind === "agents-skill").map((f) => f.path);
    expect(listedSkills).toEqual([...trackedSkillFiles].sort());
  });

  it("AC-4: report.v2.json documents the five new kinds, validates reports with and without them, and leaves report.v1.json byte-identical", () => {
    const v1Digest = createHash("sha256")
      .update(readFileSync(new URL("../../../schema/report.v1.json", import.meta.url)))
      .digest("hex");
    expect(v1Digest).toBe(V1_SCHEMA_SHA256);

    const v2 = JSON.parse(readFileSync(new URL("../../../schema/report.v2.json", import.meta.url), "utf8")) as {
      $defs: { agentSetupFile: { properties: { kind: { description: string } } } };
    };
    const description = v2.$defs.agentSetupFile.properties.kind.description;
    for (const kind of ["codex-hooks", "codex-agent", "codex-rule", "agents-skill", "agents-override-md"]) {
      expect(description, kind).toContain(kind);
    }

    const withNew = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("src/index.ts")] },
      threshold: null,
      repoFiles: [
        ".codex/hooks.json",
        ".codex/agents/reviewer.toml",
        ".codex/rules/default.rules",
        ".agents/skills/release/SKILL.md",
        "AGENTS.override.md",
        "src/index.ts",
      ],
    });
    expect(validateReport(withNew)).toBe(true);
    expect(withNew.agentSetup.summary?.byKind).toEqual({
      "agents-override-md": 1,
      "agents-skill": 1,
      "codex-agent": 1,
      "codex-hooks": 1,
      "codex-rule": 1,
    });
    expect(withNew.agentSetup.summary?.tools).toEqual(["codex"]);

    const withoutNew = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("src/index.ts")] },
      threshold: null,
      repoFiles: ["CLAUDE.md", "src/index.ts"],
    });
    expect(validateReport(withoutNew)).toBe(true);
  });

  it("AC-6: reads command hooks in root and nested .codex/hooks.json, with no project directory variable or exec form, for SI01 and SI02", () => {
    // Codex sets no project directory variable for a project hook and reads `command` alone
    // (codex-rs/hooks/src/engine/discovery.rs): any variable makes a Codex command name nothing. Claude Code's files
    // still read CLAUDE_PROJECT_DIR, and only it.
    expect(hookShellWords("python3 scripts/missing.py", "codex")).toEqual(["python3", "scripts/missing.py"]);
    expect(hookShellWords('python3 "${CODEX_PROJECT_DIR}/scripts/missing.py"', "codex")).toBeNull();
    expect(hookShellWords('python3 "${CLAUDE_PROJECT_DIR}/scripts/missing.py"', "codex")).toBeNull();
    expect(hookShellWords('python3 "${CLAUDE_PROJECT_DIR}/scripts/missing.py"', "claude-code")).toEqual([
      "python3",
      "\u0000/scripts/missing.py",
    ]);
    expect(hookShellWords('python3 "${CODEX_PROJECT_DIR}/scripts/missing.py"', "claude-code")).toBeNull();

    const rootHook = ".codex/hooks.json";
    const nestedHook = "pkg/a/.codex/hooks.json";
    const repoFiles = [rootHook, nestedHook, "pkg/a/scripts/present.mjs", "package.json", "Makefile", "src/index.ts"];
    expect(staleSettingsPaths(repoFiles)).toEqual([rootHook, nestedHook]);

    const report = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified(rootHook), modified(nestedHook)] },
      threshold: null,
      repoFiles,
      staleInstructionSources: {
        instructions: { files: [], dropped: [] },
        settings: {
          files: [
            { path: rootHook, text: fixture("stale-hooks/codex-hooks.json.txt") },
            { path: nestedHook, text: fixture("stale-hooks/codex-hooks-nested.json.txt") },
          ],
          dropped: [],
        },
        packageJson: { head: fixture("stale-hooks/package.json.txt") },
        makefile: { head: fixture("stale-hooks/Makefile.txt") },
      },
    });
    expectValidReport(report);
    expect(report.verdict).toBe("warn");
    // The exec-form hook (line 17) and the one on ${CODEX_PROJECT_DIR} (line 22) name nothing.
    expect((report.setupHealth?.stale ?? []).map((f) => `${f.id} ${f.kind} ${f.path}:${f.line} ${f.token}`)).toEqual([
      "SI01 command .codex/hooks.json:9 npm run tsc",
      "SI02 path .codex/hooks.json:13 scripts/missing.py",
      "SI02 path pkg/a/.codex/hooks.json:17 pkg/a/scripts/gone.mjs",
    ]);
    expect(report.messages.find((m) => m.code === "SETUP_STALE_SI01")?.text).toContain("settings hooks");
    expect(report.messages.find((m) => m.code === "SETUP_STALE_SI02")?.text).toContain("settings hooks");

    // Control: when script and referenced files exist, nothing is reported.
    const cleanRepoFiles = [rootHook, "scripts/missing.py", "package.json", "Makefile", "src/index.ts"];
    const clean = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified(rootHook)] },
      threshold: null,
      repoFiles: cleanRepoFiles,
      staleInstructionSources: {
        instructions: { files: [], dropped: [] },
        settings: {
          files: [{ path: rootHook, text: fixture("stale-hooks/codex-hooks.json.txt") }],
          dropped: [],
        },
        packageJson: { head: fixture("stale-hooks/package-with-tsc.json.txt") },
        makefile: { head: fixture("stale-hooks/Makefile.txt") },
      },
    });
    expectValidReport(clean);
    expect(clean.setupHealth).toBeUndefined();
  });

  it("checks AGENTS.override.md in P07, never against the AGENTS.md it replaces, and in SI01–SI03", () => {
    // Codex reads AGENTS.override.md in place of the AGENTS.md of its directory (codex-rs/core/src/agents_md.rs) and no
    // other tool reads it, so P07 does not compare the two: a directory with only these two is not read for P07.
    expect(agentInstructionPaths(scanAgentSetup(["AGENTS.md", "AGENTS.override.md", "src/index.ts"]))).toEqual([]);
    const repoFiles = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", "package.json", "src/index.ts"];
    expect(agentInstructionPaths(scanAgentSetup(repoFiles))).toEqual(["AGENTS.md", "AGENTS.override.md", "CLAUDE.md"]);

    const policy: ResolvedPolicy = {
      source: "app",
      version: 1,
      fetchedAt: "2026-12-21T00:00:00.000Z",
      document: { version: 1 },
    };
    const overrideText = "Run `npm run missing` and inspect `src/gone.ts` or [guide](docs/gone.md).\n";
    const instructionFiles = [
      { path: "AGENTS.md", text: "Run `pnpm test`.\n" },
      { path: "AGENTS.override.md", text: overrideText },
      { path: "CLAUDE.md", text: "Run `pnpm test`.\n" },
    ];
    const report = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("AGENTS.override.md")] },
      threshold: null,
      repoFiles,
      policy,
      agentInstructionSources: { files: instructionFiles, dropped: [] },
      staleInstructionSources: {
        instructions: { files: instructionFiles, dropped: [] },
        packageJson: { head: fixture("stale-hooks/package.json.txt") },
        makefile: { head: null },
      },
    });
    expectValidReport(report);
    // The override (npm) contradicts CLAUDE.md (pnpm), not the AGENTS.md (pnpm) it replaces.
    const p07 = (report.policy?.violations ?? []).filter((v) => v.id === "P07");
    expect(p07.map((v) => v.path)).toEqual(["AGENTS.override.md", "CLAUDE.md"]);
    expect(p07.find((v) => v.path === "AGENTS.override.md")?.detail).toContain("in CLAUDE.md:1");
    expect((report.setupHealth?.stale ?? []).map((f) => `${f.id} ${f.path}:${f.line} ${f.token}`)).toEqual([
      "SI01 AGENTS.override.md:1 npm run missing",
      "SI02 AGENTS.override.md:1 src/gone.ts",
      "SI03 AGENTS.override.md:1 docs/gone.md",
    ]);

    // With only AGENTS.md and its override, P07 finds nothing even when it is given both texts.
    const pair = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("AGENTS.override.md")] },
      threshold: null,
      repoFiles: ["AGENTS.md", "AGENTS.override.md", "src/index.ts"],
      policy,
      agentInstructionSources: { files: instructionFiles.slice(0, 2), dropped: [] },
    });
    expectValidReport(pair);
    expect((pair.policy?.violations ?? []).filter((v) => v.id === "P07")).toEqual([]);
  });

  it("leaves an empty non-Markdown file of a skill out of AGENT_SETUP_FILE_EMPTY and keeps an empty SKILL.md in", () => {
    const repoFiles = [
      ".agents/skills/lint/SKILL.md",
      ".agents/skills/lint/py.typed",
      ".agents/skills/lint/scripts/__init__.py",
      ".agents/skills/stub/SKILL.md",
      ".claude/skills/fmt/scripts/__init__.py",
      "src/index.ts",
    ];
    const repoFileBytes = new Map(repoFiles.map((path) => [path, path === ".agents/skills/lint/SKILL.md" ? 120 : 0]));
    const report = check({
      version: "0.17.0",
      coverage: { text: MINIMAL_LCOV, format: "lcov" },
      diff: { parsed: [modified("src/index.ts")] },
      threshold: null,
      repoFiles,
      repoFileBytes,
    });
    expectValidReport(report);
    expect(report.messages.filter((m) => m.code === "AGENT_SETUP_FILE_EMPTY").map((m) => m.text)).toEqual([
      "1 agent setup file is empty: `.agents/skills/stub/SKILL.md`.",
    ]);
    // The helpers stay in the inventory.
    expect(report.agentSetup.files.map((f) => f.path)).toEqual(repoFiles.filter((path) => path !== "src/index.ts"));
  });
});
