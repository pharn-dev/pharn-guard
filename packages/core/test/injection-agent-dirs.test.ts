import { describe, expect, it } from "vitest";
import {
  INJECTION_INSTRUCTION_KINDS,
  instructionKindOf,
  isDefaultExemptPath,
  isPriorityInjectionPath,
  vendoredInstruction,
} from "../src/injection/paths.js";
import { scanInjection } from "../src/injection/scan.js";
import { type AgentSetupKind, classifySetupPath, SETUP_RULES } from "../src/setup/scan.js";
import { addedFileDiff, injectionFixture, parseForInjection } from "./injection-fixture.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// Which paths the prompt-injection scan exempts or knows: a file an agent loads is read whatever its name or its
// directory inside the agent directory, and in any letter case (macOS and Windows open `.CursorRules` as
// `.cursorrules`). The setup inventory (`classifySetupPath`) keeps its own, exact rules.

const findings = (name: string) => scanInjection(parseForInjection(injectionFixture(name))).findings;

describe("agent directories: names and directories that looked exempt", () => {
  it("scans a README, a dot-file and a test data directory that an agent loads", () => {
    const paths = [
      ".claude/agents/__fixtures__/a.md",
      ".claude/commands/README.test.md",
      ".claude/rules/.a.test.md",
      ".claude/rules/.claude/skills/README.test.md",
      ".claude/rules/README.test.md",
      ".claude/rules/testdata/README.spec.md",
      ".claude/rules/testdata/x.md",
      ".claude/skills/testdata/SKILL.md",
      ".claude/skills/x/testdata/SKILL.md",
      ".clinerules/skills/x/README.test.md",
      ".cursor/rules/README.test.mdc",
      ".roo/rules/testdata/notes",
      "packages/a/.Claude/Rules/Readme.spec.MD",
    ];
    const list = findings("agent-dirs-trigger.diff.txt");
    expect(list.filter((f) => f.id === "PI01").map((f) => f.path)).toEqual(paths);
    expect(list.filter((f) => f.id === "PI03").map((f) => f.path)).toEqual(paths);
  });

  it("still skips the same text in files no agent loads, and in an agent directory that is itself test data", () => {
    expect(findings("agent-dirs-clean.diff.txt")).toEqual([]);
  });

  it.each([
    ".claude/rules/.test.md",
    ".claude/rules/a/b/README.test.md",
    ".claude/rules/testdata",
    ".claude/rules/a/testdata/b/x.md",
    ".claude/skills/x/.claude/rules/README.test.md",
    ".claude/skills/x/.claude/rules/testdata/a.md",
    ".claude/skills/__fixtures__/skill.MD",
    ".CLAUDE/skills/testdata/SKILL.md",
    // Cursor, Continue and OpenCode look for a SKILL.md in subfolders too, so its depth does not matter.
    ".claude/skills/testdata/a/SKILL.md",
    ".github/prompts/README.test.prompt.md",
    ".windsurf/rules/testdata/a.md",
    ".clinerules/testdata/a",
    "packages/a/.clinerules/testdata/a",
    "packages/a/.roo/rules-code/__fixtures__/a",
    "node_modules/x/.claude/rules/README.test.md",
    "node_modules/x/.claude/skills/y/a.test.md",
    "node_modules/x/.GitHub/prompts/a.test.prompt.md",
    ".github/instructions/testdata/a.instructions.md",
    "packages/a/.github/instructions/__fixtures__/a.instructions.md",
    "packages/a/.continue/rules/a.test.yaml",
    ".claude/rules/.claude/hooks/x.test.md",
  ])("does not exempt %s", (path) => {
    expect(isDefaultExemptPath(path)).toBe(false);
  });

  it.each([
    ".claude/rules/README.test.txt",
    ".claude/rules/README.test.png",
    ".claude/testdata/x.md",
    ".claude/skills/x/README.spec.md",
    ".claude/skills/testdata/notes.md",
    "my.claude/rules/README.test.md",
    "testdata/.claude/skills/testdata/SKILL.md",
    "src/__fixtures__/.clinerules/testdata/a",
    "fixtures/.Claude/rules/testdata/a.md",
    ".github/instructions/testdata/notes.md",
    ".claude/hooks/x.test.md",
    "node_modules/x/.claude/skills/y/README.test.md",
    "packages/a/.windsurf/a.test.md",
    "packages/a/windsurf/rules/a.test.md",
  ])("exempts %s", (path) => {
    expect(isDefaultExemptPath(path)).toBe(true);
  });
});

/** A test-named file in each directory whose files the inventory knows as instructions. */
const AGENT_DIRS: readonly [AgentSetupKind, string][] = [
  ["claude-skill", ".claude/skills/x/a.test.md"],
  ["claude-agent", ".claude/agents/a.test.md"],
  ["claude-command", ".claude/commands/a.test.md"],
  ["claude-rule", ".claude/rules/a.test.md"],
  ["cursor-rules", ".cursor/rules/a.test.mdc"],
  ["agents-skill", ".agents/skills/x/a.test.md"],
  ["codex-agent", ".codex/agents/a.test.toml"],
  ["codex-rule", ".codex/rules/a.test.rules"],
  ["copilot-instructions-scoped", ".github/instructions/a.test.instructions.md"],
  ["copilot-agents", ".github/agents/a.test.md"],
  ["copilot-prompts", ".github/prompts/a.test.prompt.md"],
  ["windsurf-rules", ".windsurf/rules/a.test.md"],
  ["cline-rules", ".clinerules/a.test.md"],
  ["continue-rules", ".continue/rules/a.test.md"],
  ["roo-rules", ".roo/rules/a.test.md"],
  ["roo-rules", ".roo/rules-code/a.test.md"],
  ["amazonq-rules", ".amazonq/rules/a.test.md"],
  ["augment-rules", ".augment/rules/a.test.md"],
  ["kiro-steering", ".kiro/steering/a.test.md"],
];

describe("a file an agent loads, wherever its directory is and whatever it is called", () => {
  /** The signal ids found per path, for a file that adds a phrase with U+202E, a hidden phrase and a hex run. */
  const idsByPath = (name: string) => {
    const ids: Record<string, string> = {};
    for (const { path, id } of findings(name)) if (!ids[path]?.includes(id)) ids[path] = `${ids[path] ?? ""}${id} `;
    return ids;
  };

  it("is read by every signal, and PI05 flags it in vendored code", () => {
    const text = "PI01 PI02 PI03 PI04 ";
    const vendored = `${text}PI05 `;
    expect(idsByPath("agent-files-trigger.diff.txt")).toEqual({
      ".claude/rules/README.md": text,
      ".claude/rules/node_modules/a.md": text,
      ".claude/rules/test/x.md": text,
      ".clinerules/README": text,
      ".github/instructions/testdata/a.instructions.md": text,
      "packages/a/.clinerules/x": text,
      "packages/a/.windsurf/rules/a.test.md": text,
      "node_modules/x/.claude/skills/y/a.test.md": vendored,
      "node_modules/x/.github/prompts/a.test.prompt.md": vendored,
      "vendor/.claude/rules/vendor/a.md": vendored,
      "vendor/k/.claude/rules/.claude/hooks/x.md": vendored,
      "vendor/k/.claude/rules/README.md": vendored,
      "vendor/k/.claude/skills/vendor/SKILL.md": vendored,
      "vendor/k/.cursor/rules/a/b/c/d/e/f/g/h.mdc": vendored,
      // Renames without an edit: the file's or only its folder's letter case, and out of a directory no signal read.
      "Vendor/x/CLAUDE.md": "PI05 ",
      "vendor/y/AGENTS.md": "PI05 ",
      "vendor/x/AGENTS.md": "PI05 ",
    });
  });

  it("is not a look-alike: other files of such directories, a skill's README and test data, a rules folder called vendor", () => {
    expect(findings("agent-files-clean.diff.txt")).toEqual([]);
  });

  it("has a kind in a package and in vendored code, for every directory the inventory knows", () => {
    const kinds = SETUP_RULES.filter((rule) => rule.directory === true).map((rule) => rule.kind);
    const read = kinds.filter((kind) => INJECTION_INSTRUCTION_KINDS.includes(kind));
    expect(AGENT_DIRS.map(([kind]) => kind).sort()).toEqual([...read, "copilot-instructions-scoped"].sort());
    for (const [kind, path] of AGENT_DIRS) {
      expect(classifySetupPath(path), path).toBe(kind);
      expect(instructionKindOf(`packages/b/${path}`), path).toBe(kind);
      const vendored = `node_modules/b/${path}`;
      expect(isDefaultExemptPath(vendored), path).toBe(false);
      expect(vendoredInstruction(vendored), path).toEqual({ dir: "node_modules", kind });
      expect(isDefaultExemptPath(`testdata/${path}`), path).toBe(true);
    }
  });

  it.each([
    [".claude/rules/README.txt", null],
    [".claude/rules/.gitkeep", null],
    [".claude/rules/.md", "claude-rule"],
    [".clinerules/.DS_Store", null],
    [".claude/skills/x/README.md", null],
    [".claude/skills/x/node_modules/y/index.js", null],
    [".claude/skills/node_modules/SKILL.md", "claude-skill"],
    [".claude/agents/README.md", "claude-agent"],
    [".roo/rules/README", "roo-rules"],
    ["packages/a/.cursor/README.md", null],
  ])("gives %s the kind %s", (path, kind) => {
    expect(instructionKindOf(path)).toBe(kind);
  });

  it("reads a locale directory of an agent directory like any other: directional marks are findings there", () => {
    const mark = [`Use tabs.${String.fromCharCode(0x200e)}`];
    const ids = (path: string) => scanInjection(parseForInjection(addedFileDiff(path, mark))).findings.map((f) => f.id);
    expect(ids(".claude/rules/lang/x.md")).toEqual(["PI01"]);
    expect(ids("app/lang/x.md")).toEqual([]);
    expect(ids("app/lang/.claude/rules/x.md")).toEqual([]);
  });
});

/** One path of each kind the scan takes for an agent instruction file, spelled as the inventory knows it. */
const SAMPLES: Record<string, string> = {
  "claude-md": "a/CLAUDE.md",
  "claude-local-md": "a/CLAUDE.local.md",
  "agents-md": "a/AGENTS.md",
  "agents-override-md": "a/AGENTS.override.md",
  "gemini-md": "a/GEMINI.md",
  goosehints: "a/.goosehints",
  "cursor-rules": ".cursorrules",
  "claude-rule": "a/.claude/rules/x.md",
  "copilot-instructions": ".github/copilot-instructions.md",
  "copilot-instructions-scoped": ".github/instructions/x.instructions.md",
  "windsurf-rules": ".windsurfrules",
  "cline-rules": ".clinerules/x.md",
  "conventions-md": "CONVENTIONS.md",
  "continue-rules": ".continuerules",
  "roo-rules": ".roorules-code",
  "amazonq-rules": ".amazonq/rules/x.md",
  "junie-guidelines": ".junie/guidelines.md",
  "zed-rules": ".rules",
  "augment-rules": ".augment-guidelines",
  "kiro-steering": ".kiro/steering/x.md",
  "claude-skill": "a/.claude/skills/x/run.sh",
  "claude-agent": ".claude/agents/x.md",
  "claude-command": ".claude/commands/x.md",
  "agents-skill": "a/.agents/skills/x/run.sh",
  "codex-agent": ".codex/agents/x.toml",
  "codex-rule": ".codex/rules/x.rules",
  "copilot-agents": ".github/agents/x.md",
  "copilot-prompts": ".github/prompts/x.prompt.md",
  "claude-settings": ".claude/settings.json",
  "claude-settings-local": ".claude/settings.local.json",
  "codex-hooks": ".codex/hooks.json",
} satisfies Partial<Record<AgentSetupKind, string>>;

describe("letter case: an agent file is the same file in any letter case", () => {
  it("PI02, PI04 and PI05 find it, and a rename into the name Linux opens is still reported", () => {
    const blob = "hex run of 220 characters";
    expect(findings("letter-case-trigger.diff.txt")).toEqual([
      { id: "PI02", path: ".CursorRules", line: 1, detail: "phrase PH02 in an HTML comment" },
      { id: "PI04", path: ".Claude/commands/x.md", line: 1, detail: blob },
      { id: "PI04", path: ".CursorRules", line: 2, detail: blob },
      { id: "PI04", path: "agents.MD", line: 1, detail: blob },
      { id: "PI05", path: "Vendor/lib/.CursorRules", line: null, detail: "cursor-rules file under vendor/" },
      { id: "PI05", path: "node_modules/lib/Claude.md", line: null, detail: "claude-md file under node_modules/" },
      { id: "PI05", path: "vendor/kit/.cursorrules", line: null, detail: "cursor-rules file under vendor/" },
    ]);
  });

  it("leaves look-alike names, and edits and renames of a file already vendored, alone", () => {
    expect(findings("letter-case-clean.diff.txt")).toEqual([]);
  });

  it("knows a sample of every instruction kind in upper case, lower case and as written", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...INJECTION_INSTRUCTION_KINDS].sort());
    for (const [kind, path] of Object.entries(SAMPLES)) {
      expect(classifySetupPath(path), path).toBe(kind);
      for (const spelled of [path, path.toUpperCase(), path.toLowerCase()]) {
        expect(instructionKindOf(spelled), spelled).toBe(kind);
        expect(isPriorityInjectionPath(spelled), spelled).toBe(true);
        expect(vendoredInstruction(`VENDOR/${spelled}`), spelled).toEqual({ dir: "vendor", kind });
      }
    }
  });

  it("never names less than the exact spelling does: an inner directory in another case hides nothing", () => {
    expect(vendoredInstruction("vendor/.claude/rules/Vendor/a.md")).toEqual({ dir: "vendor", kind: "claude-rule" });
    expect(vendoredInstruction("Vendor/README.md")).toBeNull();
    expect(instructionKindOf("docs/conventions.md")).toBeNull();
  });

  it("fails the check when `.CursorRules` is too long to scan in full, where `notes.txt` only warns", () => {
    const run = (path: string) => {
      const report = check({
        version: "0.1.0",
        coverage: { text: "TN:\nend_of_record\n", format: "lcov" },
        diff: { text: addedFileDiff(path, Array(50_001).fill("Use tabs.")) },
        repoRoot: "/repo",
        threshold: null,
        repoFiles: [path],
      });
      expectValidReport(report);
      return report.messages.find((m) => m.code === "INJECTION_TEXT_TRUNCATED")?.level;
    };
    expect(run(".CursorRules")).toBe("error");
    expect(run("notes.txt")).toBe("warn");
  });
});
