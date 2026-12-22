import { type CheckInput, check } from "../src/check.js";
import { SEVERITY as DEPENDENCY_SEVERITIES } from "../src/dependencies/check.js";
import { DEFAULT_INJECTION_SEVERITIES } from "../src/injection/policy.js";
import { POLICY_RULE_IDS } from "../src/policy/limits.js";
import type { PolicyDocument, PolicySettings } from "../src/policy/types.js";
import type { Report } from "../src/report.js";
import { levelOf } from "../src/secrets/messages.js";
import { staleInstructionMessages } from "../src/setup/stale.js";
import { DEFAULT_SPEC_SEVERITIES } from "../src/spec/policy.js";
import { messageCodes } from "./codeTable.js";
import { signalIds } from "./contract-names.js";
import { sideFiles } from "./dependencies-helpers.js";
import { FIXTURES, fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";

// The default level of every signal and rule as the code has it, to compare with the table of the 1.0 contract
// (docs/RELEASING.md). A family that holds its levels as constants is read from them. The test-integrity signals and the
// policy rules set the level of each finding, so here one change per id runs through check() and its strongest finding
// counts. The findings of an id that have a lower level are held by the tests of that check, not here.

/** One change per test-integrity signal, with a finding of the highest level the signal has in the mode `block`. */
const SIGNAL_CHANGES = [
  "test-integrity/TI01/block-root-tests.diff",
  "test-integrity/TI02/block-removed-it",
  "test-integrity/TI03/block-it-skip-existing.diff",
  "test-integrity/TI04/block-it-only.diff",
  "test-integrity/TI05/block-emptied",
  "switched-off/ti06-if-false",
  "test-integrity/TI07/warn-tobe-number",
  "test-integrity/TI08/warn-inline-rewrite.diff",
  "test-integrity/TI09/block-vitest-include-narrowed",
  "test-integrity/TI10/block-or-true.diff",
  "test-integrity/TI11/block-test-step-removed.diff",
  "test-integrity/TI12/warn-index-file",
  "test-integrity/TI13/block-istanbul-next.diff",
  "test-integrity/TI14/block-threshold-lowered.diff",
  "test-integrity/TI16/info-ts-expect-error.diff",
  "test-integrity/TI17/warn-self-assertequal-bare.diff",
];

/** A policy, and what an agent adds that breaks every rule of it. */
const POLICY: PolicyDocument = {
  version: 1,
  setup: {
    expect: ["gemini"],
    forbidden_permissions: ["Bash(rm:*)"],
    required_permissions_deny: ["Bash(curl:*)"],
    allowed_mcp_servers: ["github"],
    forbidden_mcp_servers: ["rogue"],
    required_hooks: [{ event: "PreToolUse", matcher: "Bash" }],
    forbidden_files: ["CLAUDE.md"],
  },
  agents: { protected_paths: [".claude/**"], max_files: 1 },
};
const ADDED = [
  { path: ".claude/settings.json", text: '{ "permissions": { "allow": ["Bash(rm x)"] } }' },
  { path: ".mcp.json", text: '{ "mcpServers": { "rogue": { "command": "x" } } }' },
  { path: "src/a.ts", text: "export const a = 1;\n" },
];

function run(input: Pick<CheckInput, "diff"> & Partial<CheckInput>): Report {
  const coverage = { missingFile: "lcov.info" };
  const report = check({ version: "0.1.0", coverage, threshold: null, repoFiles: [], ...input });
  expectValidReport(report);
  return report;
}

function signals(change: string) {
  const side = (name: string) => ({ files: sideFiles(`${FIXTURES}${change}/${name}`), dropped: [] });
  const input = change.endsWith(".diff")
    ? { diff: { text: fixture(change) } }
    : { diff: { text: fixture(`${change}/change.diff`) }, testSources: { base: side("base"), head: side("head") } };
  return run({ ...input, testIntegrityMode: { input: "block" } }).testIntegrity.signals;
}

/** The violations of `POLICY` with these rule levels, in an agent's pull request that names an incident. */
function violations(rules: NonNullable<PolicySettings["rules"]>) {
  const added = { files: ADDED, dropped: [] };
  const paths = ADDED.map(({ path }) => path);
  const instructions = [
    { path: "AGENTS.md", text: "Run `npm test`.\n" },
    { path: "CLAUDE.md", text: "Run `pnpm test`.\n" },
  ];
  const report = run({
    diff: { parsed: paths.map((path) => ({ path, oldPath: path, status: "added", addedLines: [1] })) },
    repoFiles: ["AGENTS.md", "CLAUDE.md", ...paths],
    policy: { source: "app", version: 1, document: { ...POLICY, policy: { rules } } },
    policySettingsSources: added,
    agentInstructionSources: { files: instructions, dropped: [] },
    selfModificationSources: { base: { files: [], dropped: [] }, head: added },
    agentPrFacts: { pr: { author: { login: "claude[bot]", type: "Bot" }, labels: [], commits: [] } },
    fixes: ["INC-1"],
    taskContract: { source: "none", reason: "no-block" },
  });
  return report.policy?.violations ?? [];
}

/** P10: a policy that could not be read, in a workflow that does not say `policy: required`. */
function unread() {
  const unavailable = { reason: "timeout", required: false } as const;
  const policy = { source: "none", version: null, document: null, unavailable } as const;
  return run({ diff: { parsed: [] }, policy }).policy?.violations ?? [];
}

/** Every id's default level: `off` when it reports only if a policy sets it, `none` when nothing emits it. */
export function codeLevels(): Record<string, string> {
  const levels: Record<string, string> = {};
  for (const id of [...signalIds(), ...POLICY_RULE_IDS]) levels[id] = "none";
  for (const { id } of violations({ P15: "warn", P16: "warn" })) levels[id] = "off";
  const rank = ["none", "off", "info", "warn", "block"];
  for (const { id, severity } of [...SIGNAL_CHANGES.flatMap(signals), ...violations({}), ...unread()]) {
    if (rank.indexOf(severity) > rank.indexOf(levels[id] ?? "none")) levels[id] = severity;
  }
  const at = { path: "AGENTS.md", line: 1, kind: "path" } as const;
  const stale = (["SI01", "SI02", "SI03"] as const).map((id) => ({ id, ...at }));
  const secrets = messageCodes().filter((code) => /^AGENT_CONFIG_SECRET_S\d\d$/.test(code));
  const messages = [
    ...staleInstructionMessages(stale, {}),
    ...secrets.map((code) => ({ code, level: levelOf(code.slice(-3)) })),
  ];
  for (const { code, level } of messages) levels[code.replace(/^.*_/, "")] = level === "error" ? "block" : level;
  return { ...levels, ...DEFAULT_INJECTION_SEVERITIES, ...DEFAULT_SPEC_SEVERITIES, ...DEPENDENCY_SEVERITIES };
}
