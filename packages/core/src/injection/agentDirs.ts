/**
 * Agent directories the prompt-injection scan knows besides the setup inventory's (`SETUP_RULES`): the report's setup
 * kinds stay as they are, and the scan still reads what a tool loads. Only directories a tool's own documentation or
 * source names are here, each with that source (read in December 2026). Plain data: nothing is read.
 */

/** A directory whose files a tool reads as instructions, as `<tool directory>/<folder>` in lower case. */
interface AgentDirs {
  /** Where the tool's maker says so. */
  source: string;
  /** Folders whose files are loaded or offered by name: rules, commands, workflows, prompts and agents. */
  files?: readonly string[];
  /** Tool directories whose own Markdown files are loaded: directly in them, or one folder below. */
  own?: readonly string[];
  /** Skill folders: only a `SKILL.md`, or a Markdown file directly in the folder, is loaded by itself. */
  skills?: readonly string[];
  /** Skill folders that also exist once per mode, as `<folder>-<mode>`. */
  modeSkills?: readonly string[];
  /** Skill folders whose base folder is in `SETUP_RULES`, so only their `<folder>-<mode>` variants are scan-only. */
  modeOnlySkills?: readonly string[];
}

const AGENT_DIRS: readonly AgentDirs[] = [
  // Amazon Q Developer CLI: AGENTS_DIR and PROMPTS_DIR.
  {
    source: "https://github.com/aws/amazon-q-developer-cli/blob/main/crates/chat-cli/src/util/paths.rs",
    files: [".amazonq/cli-agents", ".amazonq/prompts"],
  },
  // Augment (Auggie): custom commands, subagents and skills.
  { source: "https://docs.augmentcode.com/cli/custom-commands", files: [".agents/commands", ".augment/commands"] },
  { source: "https://docs.augmentcode.com/cli/subagents", files: [".augment/agents"] },
  { source: "https://docs.augmentcode.com/cli/skills", skills: [".augment/skills"] },
  // Claude Code: output styles, and the memory a subagent starts with.
  { source: "https://code.claude.com/docs/en/output-styles", files: [".claude/output-styles"] },
  { source: "https://code.claude.com/docs/en/sub-agents", files: [".claude/agent-memory"] },
  // Cline: resolveWorkspaceRulesConfigPaths, resolveWorkflowsConfigSearchPaths and resolveAgentConfigSearchPaths.
  {
    source: "https://github.com/cline/cline/blob/main/sdk/packages/shared/src/storage/paths.ts",
    files: [".cline/agents", ".cline/rules", ".cline/workflows"],
    skills: [".cline/skills"],
  },
  // Continue: the folders of `.continue` whose Markdown and YAML files hold prompts and agents.
  {
    source: "https://github.com/continuedev/continue/blob/main/core/config/loadLocalAssistants.ts",
    files: [".continue/agents", ".continue/assistants", ".continue/configs", ".continue/prompts"],
  },
  {
    source: "https://github.com/continuedev/continue/blob/main/core/config/markdown/loadMarkdownSkills.ts",
    skills: [".continue/skills"],
  },
  // Copilot: skills.
  { source: "https://docs.github.com/en/copilot/concepts/agents/about-agent-skills", skills: [".github/skills"] },
  // Cursor: slash commands and subagents; and skills, those of Codex included.
  { source: "https://cursor.com/changelog/1-6", files: [".cursor/commands"] },
  { source: "https://docs.grok.com/build/agents-window/subagents", files: [".cursor/agents"] },
  { source: "https://cursor.com/docs/skills", skills: [".codex/skills", ".cursor/skills"] },
  // Devin, the successor of Windsurf: rules, workflows, skills and subagents.
  { source: "https://docs.devin.ai/cli/extensibility/rules", files: [".devin/rules"] },
  {
    source: "https://docs.windsurf.com/windsurf/cascade/workflows",
    files: [".devin/workflows", ".windsurf/workflows"],
  },
  { source: "https://docs.devin.ai/cli/extensibility/skills/overview", skills: [".devin/skills", ".windsurf/skills"] },
  { source: "https://docs.devin.ai/cli/subagents", files: [".agents/agents", ".devin/agents"] },
  // Factory Droid: custom droids.
  { source: "https://docs.factory.com/cli/configuration/custom-droids", files: [".factory/droids"] },
  // Gemini CLI: custom commands (TOML), subagents and skills.
  {
    source: "https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/custom-commands.md",
    files: [".gemini/commands"],
  },
  { source: "https://github.com/google-gemini/gemini-cli/blob/main/docs/core/subagents.md", files: [".gemini/agents"] },
  { source: "https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md", skills: [".gemini/skills"] },
  // Goose: skills.
  {
    source: "https://goose-docs.ai/docs/guides/context-engineering/using-skills",
    skills: [".goose/skills"],
  },
  // Grok Build: rules, subagents and skills.
  { source: "https://docs.grok.com/build/features/project-rules", files: [".grok/rules"] },
  { source: "https://docs.grok.com/build/agents-window/subagents", files: [".grok/agents"] },
  { source: "https://docs.grok.com/build/features/skills-plugins-marketplaces", skills: [".grok/skills"] },
  // JetBrains AI Assistant: project rules.
  {
    source: "https://www.jetbrains.com/help/ai-assistant/configure-project-rules.html",
    files: [".aiassistant/rules"],
  },
  // Junie: rules, the older guidelines folder, commands, subagents and skills.
  {
    source: "https://junie.jetbrains.com/docs/guidelines-and-memory.html",
    files: [".junie/guidelines", ".junie/rules"],
  },
  { source: "https://junie.jetbrains.com/docs/custom-slash-commands.html", files: [".junie/commands"] },
  { source: "https://junie.jetbrains.com/docs/junie-cli-subagents.html", files: [".junie/agents"], own: [".agents"] },
  { source: "https://junie.jetbrains.com/docs/agent-skills.html", skills: [".junie/skills"] },
  // Kilo Code: rules (those of `.kilo/rules` when its `kilo.jsonc` names them), commands, with the older workflows it
  // turns into commands at startup, and skills.
  { source: "https://kilo.ai/docs/customize/custom-rules", files: [".kilo/rules", ".kilocode/rules"] },
  { source: "https://kilo.ai/docs/customize/workflows", files: [".kilo/commands", ".kilocode/workflows"] },
  { source: "https://kilo.ai/docs/customize/skills", skills: [".kilo/skills"] },
  // Kiro: custom agents, prompts and skills.
  { source: "https://kiro.dev/docs/custom-agents/", files: [".kiro/agents"] },
  { source: "https://kiro.dev/docs/cli/chat/manage-prompts/", files: [".kiro/prompts"] },
  { source: "https://kiro.dev/docs/skills/", skills: [".kiro/skills"] },
  // OpenCode: the singular names are its older ones, and modes are agents.
  {
    source: "https://github.com/anomalyco/opencode/tree/dev/packages/core/src/config/plugin",
    files: [
      ".opencode/agent",
      ".opencode/agents",
      ".opencode/command",
      ".opencode/commands",
      ".opencode/mode",
      ".opencode/modes",
    ],
    skills: [".opencode/skill", ".opencode/skills"],
  },
  // OpenHands: the older folders of skills, whose Markdown files are loaded by themselves.
  { source: "https://docs.openhands.dev/overview/skills", files: [".openhands/microagents", ".openhands/skills"] },
  // Roo Code: slash commands; and skills, also once per mode (`.agents/skills` itself is in `SETUP_RULES`).
  { source: "https://docs.roocode.com/features/slash-commands", files: [".roo/commands"] },
  {
    source: "https://docs.roocode.com/features/skills",
    modeSkills: [".roo/skills"],
    modeOnlySkills: [".agents/skills"],
  },
  // Tabnine: guidelines.
  {
    source: "https://docs.tabnine.com/main/getting-started/tabnine-agent/guidelines",
    files: [".tabnine/guidelines"],
  },
];

/** What the scan calls a file of an agent directory the inventory does not list, and whether the directory holds skills. */
export interface ScanOnlyDir {
  label: string;
  skills: boolean;
}

/** `.cursor/commands` as `cursor-commands`: fixed words, like the inventory's kinds. */
const labelOf = (dir: string): string => dir.slice(1).replace("/", "-");

const BY_PATH: ReadonlyMap<string, ScanOnlyDir> = new Map(
  AGENT_DIRS.flatMap(({ files = [], own = [], skills = [], modeSkills = [] }) => [
    ...[...files, ...own].map((dir): [string, ScanOnlyDir] => [dir, { label: labelOf(dir), skills: false }]),
    ...[...skills, ...modeSkills].map((dir): [string, ScanOnlyDir] => [dir, { label: labelOf(dir), skills: true }]),
  ]),
);

const MODE_BY_PATH: ReadonlyMap<string, ScanOnlyDir> = new Map(
  AGENT_DIRS.flatMap(({ modeSkills = [], modeOnlySkills = [] }) =>
    [...modeSkills, ...modeOnlySkills].map((dir): [string, ScanOnlyDir] => [
      dir,
      { label: labelOf(dir), skills: true },
    ]),
  ),
);

const MODE_SKILLS: readonly string[] = [...MODE_BY_PATH.keys()];

/** Every directory above; one without a `/` counts for the Markdown files directly in it or one folder below. */
export const SCAN_ONLY_DIRS: readonly string[] = [...BY_PATH.keys()].sort();

/** The directory at `path` (one or two segments in lower case) when a tool loads its files and the inventory has it not. */
export function scanOnlyDir(path: string): ScanOnlyDir | null {
  const mode = MODE_SKILLS.find((skills) => path.startsWith(`${skills}-`));
  if (mode !== undefined) return MODE_BY_PATH.get(mode) ?? null;
  return BY_PATH.get(path) ?? null;
}
