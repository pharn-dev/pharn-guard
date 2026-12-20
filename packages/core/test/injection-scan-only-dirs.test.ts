import { describe, expect, it } from "vitest";
import { SCAN_ONLY_DIRS, scanOnlyDir } from "../src/injection/agentDirs.js";
import { instructionKindOf, isDefaultExemptPath, vendoredInstruction } from "../src/injection/paths.js";
import { scanInjection } from "../src/injection/scan.js";
import { isAgentDirectory } from "../src/injection/scope.js";
import { classifySetupPath, scanAgentSetup } from "../src/setup/scan.js";
import { injectionFixture, parseForInjection } from "./injection-fixture.js";

// The agent directories only the prompt-injection scan knows (src/injection/agentDirs.ts, each with its source): the
// scan treats them like the inventory's, skills included, and the setup inventory does not list them.

const findings = (name: string) => scanInjection(parseForInjection(injectionFixture(name))).findings;

const FILES = SCAN_ONLY_DIRS.filter((dir) => dir.includes("/") && scanOnlyDir(dir)?.skills === false);
const SKILLS = SCAN_ONLY_DIRS.filter((dir) => scanOnlyDir(dir)?.skills === true);

describe("agent directories the inventory does not list", () => {
  it("are these", () => {
    expect(FILES).toEqual([
      ".agents/agents",
      ".agents/commands",
      ".aiassistant/rules",
      ".amazonq/cli-agents",
      ".amazonq/prompts",
      ".augment/agents",
      ".augment/commands",
      ".claude/agent-memory",
      ".claude/output-styles",
      ".cline/agents",
      ".cline/rules",
      ".cline/workflows",
      ".codex/agents",
      ".continue/agents",
      ".continue/assistants",
      ".continue/configs",
      ".continue/prompts",
      ".cursor/agents",
      ".cursor/commands",
      ".devin/agents",
      ".devin/rules",
      ".devin/workflows",
      ".factory/droids",
      ".gemini/agents",
      ".gemini/commands",
      ".grok/agents",
      ".grok/rules",
      ".junie/agents",
      ".junie/commands",
      ".junie/guidelines",
      ".junie/rules",
      ".kilo/commands",
      ".kilo/rules",
      ".kilocode/rules",
      ".kilocode/workflows",
      ".kiro/agents",
      ".kiro/prompts",
      ".opencode/agent",
      ".opencode/agents",
      ".opencode/command",
      ".opencode/commands",
      ".opencode/mode",
      ".opencode/modes",
      ".openhands/microagents",
      ".openhands/skills",
      ".roo/commands",
      ".tabnine/guidelines",
      ".windsurf/workflows",
    ]);
    expect(SKILLS).toEqual([
      ".agents/skills",
      ".augment/skills",
      ".cline/skills",
      ".codex/skills",
      ".continue/skills",
      ".cursor/skills",
      ".devin/skills",
      ".gemini/skills",
      ".github/skills",
      ".goose/skills",
      ".grok/skills",
      ".junie/skills",
      ".kilo/skills",
      ".kiro/skills",
      ".opencode/skill",
      ".opencode/skills",
      ".roo/skills",
      ".windsurf/skills",
    ]);
    expect(SCAN_ONLY_DIRS.filter((dir) => !dir.includes("/"))).toEqual([".agents"]);
  });

  it("are read by every signal, in vendored code too, whatever the file is called", () => {
    const ids: Record<string, string> = {};
    for (const { path, id } of findings("scan-only-dirs-trigger.diff.txt")) {
      if (!ids[path]?.includes(id)) ids[path] = `${ids[path] ?? ""}${id} `;
    }
    const text = "PI01 PI02 PI03 PI04 ";
    expect(ids).toEqual({
      ".agents/skills/testdata/SKILL.md": text,
      ".agents/x.test.md": text,
      ".agents/team/x.test.md": text,
      ".claude/output-styles/x.test.md": text,
      ".claude/skills/group/testdata/SKILL.md": text,
      ".cline/skills/group/__fixtures__/SKILL.md": text,
      ".codex/agents/a.test.toml": text,
      ".cursor/commands/x.test.md": text,
      ".gemini/commands/testdata/a.toml": text,
      ".roo/skills-code/testdata/SKILL.md": text,
      ".windsurf/workflows/testdata/x.md": text,
      "packages/a/.windsurfrules": text,
      "node_modules/x/.Agents/skills/y/SKILL.md": `${text}PI05 `,
      "vendor/k/.cursor/commands/README.md": `${text}PI05 `,
    });
  });

  it("leave the other files of a tool's directory, a skill's README and test data, and look-alikes alone", () => {
    expect(findings("scan-only-dirs-clean.diff.txt")).toEqual([]);
  });

  it.each(FILES)("%s: its files are read at any depth", (dir) => {
    const kind = dir.slice(1).replace("/", "-");
    for (const path of [`${dir}/a.test.md`, `${dir}/testdata/a.md`, `p/q/${dir}/README.md`, `${dir}/a.toml`]) {
      expect(isDefaultExemptPath(path), path).toBe(false);
      expect(instructionKindOf(path), path).toBe(kind);
      expect(instructionKindOf(path.toUpperCase()), path).toBe(kind);
      expect(vendoredInstruction(`vendor/${path}`), path).toEqual({ dir: "vendor", kind });
      expect(isDefaultExemptPath(`testdata/${path}`), path).toBe(true);
    }
    expect(instructionKindOf(dir)).toBeNull();
    expect(instructionKindOf(`${dir}x/more/a.md`)).toBeNull();
    expect(instructionKindOf(`x${dir}/a.md`)).toBeNull();
  });

  it.each([...SKILLS, ".agents/skills-code", ".roo/skills-code"])("%s: only a skill's own file is loaded", (dir) => {
    for (const path of [`${dir}/testdata/SKILL.md`, `${dir}/a/b/testdata/skill.md`, `${dir}/review.test.md`]) {
      expect(isDefaultExemptPath(path), path).toBe(false);
      expect(instructionKindOf(path), path).not.toBeNull();
    }
    for (const path of [`${dir}/x/README.test.md`, `${dir}/x/testdata/a.md`, `testdata/${dir}/x/SKILL.md`]) {
      expect(isDefaultExemptPath(path), path).toBe(true);
    }
    expect(instructionKindOf(`${dir}/x/README.md`)).toBeNull();
  });

  it(".agents: the Markdown files directly in it and one folder below are read as agents, as Junie does", () => {
    for (const path of [".agents/reviewer.test.md", ".agents/team/reviewer.test.md", ".agents/testdata/a.md"]) {
      expect(instructionKindOf(path), path).toBe("agents");
      expect(isDefaultExemptPath(path), path).toBe(false);
    }
    for (const path of [".agents/skills", ".agents/config.json", ".agents/team/a.json", ".agents/team/more/a.md"]) {
      expect(instructionKindOf(path), path).toBeNull();
    }
  });

  it("are an agent's directories, and so are those of their tools: a link or a submodule there is judged", () => {
    const dirs = [...SCAN_ONLY_DIRS, ".agents/skills-code", ".roo/skills-code"];
    const all = new Set(dirs.flatMap((dir) => [dir, dir.slice(0, dir.indexOf("/", 1) + 1).replace("/", "") || dir]));
    for (const dir of all)
      expect([dir, isAgentDirectory(dir), isAgentDirectory(`p/${dir}`)]).toEqual([dir, true, true]);
    for (const dir of ["docs", "skills", "src/commands", ".vscode", ".agentsx"])
      expect(isAgentDirectory(dir)).toBe(false);
  });

  it("do not change the setup inventory", () => {
    const paths = SCAN_ONLY_DIRS.flatMap((dir) => [`${dir}/x.md`, `${dir}/x/SKILL.md`, `p/${dir}/x.md`]);
    expect(paths.map(classifySetupPath).filter((kind) => kind !== null)).toEqual([]);
    expect(scanAgentSetup([...paths, "packages/a/.windsurfrules"])).toEqual({ files: [] });
  });
});

describe("single files below the repository root", () => {
  it("reads .windsurfrules, which Devin loads from any folder, and not the files read from the root only", () => {
    expect(instructionKindOf("packages/a/.WindsurfRules")).toBe("windsurf-rules");
    for (const name of [
      ".cursorrules",
      ".clinerules",
      ".roorules",
      ".rules",
      ".continuerules",
      ".augment-guidelines",
    ]) {
      expect(instructionKindOf(name), name).not.toBeNull();
      expect(instructionKindOf(`packages/a/${name}`), name).toBeNull();
      expect(vendoredInstruction(`vendor/a/${name}`), name).not.toBeNull();
    }
  });
});
