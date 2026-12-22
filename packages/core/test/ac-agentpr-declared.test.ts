import { describe, expect, it } from "vitest";
import { type AgentPrFacts, detectAgentPr, KNOWN_AGENTS, parseAgentDeclarations } from "../src/agents.js";
import type { PolicyDocument } from "../src/policy/types.js";
import { renderMarkdown } from "../src/render/markdown.js";
import type { ReportMeta } from "../src/report.js";
import { fixture } from "./helpers.js";
import { expectValidReport } from "./schema.js";
import type { TextCheckInput } from "./text-coverage.js";

// CORE-811. A caller declaration is exclusive: it does not invent labels, logins or an incomplete reason.

const STUB = { author: null, labels: [] as string[], commits: [] as [] };

describe("a caller-declared agent pull request", () => {
  it("counts as an agent PR by caller-declared evidence alone, and does not when the facts name no pull request", () => {
    expect(detectAgentPr({ declaredByCaller: true, pr: STUB })).toEqual({
      isAgentPr: true,
      agentHint: null,
      evidence: ["caller-declared"],
      incomplete: null,
      coAuthors: [],
    });
    const none = detectAgentPr({ declaredByCaller: true, pr: null });
    expect(none.isAgentPr).toBe(false);
    expect(none.evidence).toEqual([]);
    expect(none.incomplete).toBeNull();
  });

  it("check() with the declaration reports P11 and names the evidence as a declaration by the caller", async () => {
    const { check } = await import("./text-coverage.js");
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "index 1111111..2222222 100644",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -2,0 +3 @@",
      "+x",
      "",
    ].join("\n");
    const report = check({
      version: "0.1.0",
      coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
      diff: { text: diff },
      repoRoot: "/home/runner/work/demo/demo",
      threshold: null,
      repoFiles: ["AGENTS.md", "src/a.ts"],
      policy: {
        source: "file",
        version: null,
        path: "policy/org.json",
        document: { version: 1, agents: { protected_paths: ["src/**"] } },
      },
      agentPrFacts: { declaredByCaller: true, pr: STUB },
    });
    expectValidReport(report);
    expect((report.policy?.violations ?? []).filter((v) => v.id === "P11").map((v) => v.path)).toEqual(["src/a.ts"]);
    const text = report.messages.find((m) => m.code === "POLICY_P11")?.text ?? "";
    expect(text.endsWith(" It counts as an agent PR by: a declaration by the caller."), text).toBe(true);
    expect(text).not.toContain("could not read");
  });
});

// CORE-480. An agent under a person's account declares its pull request with the commit trailer `Pharn-Agent: <id>`.

const message = (name: string) => fixture(`agent-pr/${name}`);
const commit = (text: string, login = "octocat") => ({ authorLogin: login, committerLogin: login, message: text });
/** A pull request of the person octocat, with one commit for each message. */
const person = (messages: string[], pr: Partial<NonNullable<AgentPrFacts["pr"]>> = {}): AgentPrFacts => ({
  pr: { author: { login: "octocat", type: "User" }, labels: [], commits: messages.map((m) => commit(m)), ...pr },
});
const declaredAs = (value: string) => `Add retry\n\nPharn-Agent: ${value}\n`;
const DECLARED = { isAgentPr: true, evidence: ["trailer-declared"], incomplete: null, coAuthors: [] };

const META: ReportMeta = {
  event: "pull_request",
  repository: "pharn-dev/pharn-guard",
  repositoryId: 123,
  prNumber: 68,
  headSha: "b".repeat(40),
  baseSha: "a".repeat(40),
  scope: "ci/check",
  runId: 9,
  runAttempt: 1,
  actor: "octocat",
  upload: { status: "skipped" },
};

async function checked(
  facts: AgentPrFacts,
  agents: PolicyDocument["agents"] = { protected_paths: ["src/**"] },
  over: Partial<TextCheckInput> = {},
) {
  const { check } = await import("./text-coverage.js");
  const report = check({
    version: "0.1.0",
    coverage: { text: fixture("golden/coverage.info"), format: "lcov" },
    diff: {
      text: "diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -2,0 +3 @@\n+x\n",
    },
    repoRoot: "/home/runner/work/demo/demo",
    threshold: null,
    repoFiles: ["AGENTS.md", "src/a.ts"],
    policy: { source: "file", version: null, path: "policy/org.json", document: { version: 1, agents } },
    meta: META,
    agentPrFacts: facts,
    ...over,
  });
  expectValidReport(report);
  return report;
}

describe("a pull request declared by the Pharn-Agent commit trailer", { timeout: 60_000 }, () => {
  it.each(["declared-no-id.txt", "declared-unknown-id.txt", "declared-malformed.txt"])(
    "%s: the trailer alone is an agent PR with no hint",
    (name) => {
      expect(detectAgentPr(person([message(name)]))).toEqual({ ...DECLARED, agentHint: null });
    },
  );

  it.each(message("declared-malformed.txt").split("\n").slice(2, -1))("%s: gives no hint on its own", (line) => {
    expect(detectAgentPr(person([`Add retry\n\n${line}\n`]))).toEqual({ ...DECLARED, agentHint: null });
  });

  it("each id of the known list gives its own hint, in any letter case", () => {
    for (const { hint } of KNOWN_AGENTS) {
      expect(detectAgentPr(person([declaredAs(hint)]))).toEqual({ ...DECLARED, agentHint: hint });
      expect(detectAgentPr(person([declaredAs(hint.toUpperCase())])).agentHint).toBe(hint);
    }
  });

  it("the squash message pharn-loop writes today, with only its run id, declares nothing", () => {
    const detection = detectAgentPr(person([message("pharn-loop-squash.txt")]));
    expect(detection.isAgentPr).toBe(false);
    expect(detection.evidence).toEqual([]);
  });

  it("the squash message planned for pharn-loop (CORE-694) is an agent PR with the hint of the adapter it names", () => {
    // Not output of pharn-loop: its message of today plus the trailer CORE-694 plans there, with the key defined here.
    const planned = message("pharn-loop-squash-planned.txt");
    expect(planned).toBe(`${message("pharn-loop-squash.txt")}Pharn-Agent: codex\n`);
    expect(detectAgentPr(person([planned]))).toEqual({ ...DECLARED, agentHint: "codex" });
  });

  it("a line that only looks like the trailer declares nothing", () => {
    const detection = detectAgentPr(person([message("declared-near-miss.txt")]));
    expect(detection.isAgentPr).toBe(false);
    expect(detection.evidence).toEqual([]);
  });

  it("reads the key after spaces or tabs, a padded value, CRLF line ends and a line that is not the last", () => {
    for (const text of [
      "Fix\n\n \tPHARN-AGENT:codex\n",
      "Fix\n\nPharn-Agent: \t codex \t\n",
      "Fix\r\n\r\nPharn-Agent: codex\r\n",
      "Fix\n\nPharn-Agent: codex\n\nMore text\n",
    ])
      expect(parseAgentDeclarations(text), JSON.stringify(text)).toEqual([{ hint: "codex" }]);
  });

  it("a known login or e-mail wins over a declared id, also over one earlier in the list", () => {
    const byAuthor = person([declaredAs("codex")], { author: { login: "claude[bot]", type: "Bot" } });
    expect(detectAgentPr(byAuthor).agentHint).toBe("claude-code");
    expect(detectAgentPr(person([message("declared-with-claude-trailer.txt")])).agentHint).toBe("claude-code");
    const byCommitter = person([], { commits: [commit(declaredAs("claude-code"), "devin-ai-integration[bot]")] });
    expect(detectAgentPr(byCommitter).agentHint).toBe("devin");
  });

  it("evidence that names no agent leaves the hint to the declared id", () => {
    const labelled = detectAgentPr(person([declaredAs("codex")], { labels: ["agent"] }));
    expect(labelled.evidence).toEqual(["trailer-declared", "label"]);
    expect(labelled.agentHint).toBe("codex");
    const bot = person([declaredAs("codex")], { author: { login: "acme-app[bot]", type: "Bot" } });
    expect(detectAgentPr(bot).agentHint).toBe("codex");
  });

  it("several declared ids give the first of the known list, whatever the order of the commits", () => {
    const messages = [declaredAs("devin"), declaredAs("acme-coder"), declaredAs("codex")];
    expect(detectAgentPr(person(messages)).agentHint).toBe("codex");
    expect(detectAgentPr(person(messages.reverse())).agentHint).toBe("codex");
  });

  it("keeps the bounds of the trailer reader: 65,536 units, no cut line, 50 trailers", () => {
    const line = "Pharn-Agent: codex";
    const upTo = (units: number) => `${"x".repeat(units - 1)}\n`;
    const whole = `${upTo(65_536 - line.length)}${line}\nrest\n`;
    expect(parseAgentDeclarations(whole)).toEqual([{ hint: "codex" }]);
    // The bound falls right after `codex`: the cut id is not read as a shorter one.
    const cut = `${upTo(65_536 - line.length)}${line}-next\n`;
    expect(detectAgentPr(person([cut])).isAgentPr).toBe(false);
    expect(detectAgentPr(person([cut.slice(0, 65_537)])).isAgentPr).toBe(false);
    expect(parseAgentDeclarations(`${upTo(65_600)}${line}\n`)).toEqual([]);
    // With CRLF a line whose text ends exactly at the bound is lost; one unit earlier it is read.
    expect(parseAgentDeclarations(`${upTo(65_536 - line.length)}${line}\r\nrest\n`)).toEqual([]);
    expect(parseAgentDeclarations(`${upTo(65_535 - line.length)}${line}\r\nrest\n`)).toEqual([{ hint: "codex" }]);

    const unknown = (n: number) => "Pharn-Agent: acme\n".repeat(n);
    expect(parseAgentDeclarations(`${unknown(60)}`)).toHaveLength(50);
    expect(detectAgentPr(person([`${unknown(50)}${line}\n`])).agentHint).toBeNull();
    expect(detectAgentPr(person([`${unknown(49)}${line}\n`])).agentHint).toBe("codex");
    expect(parseAgentDeclarations(`${line}${"<".repeat(1024 * 1024)}`)).toEqual([]);
    expect(parseAgentDeclarations("")).toEqual([]);
  });

  it("a caller declaration ignores the trailers", () => {
    const facts = { ...person([declaredAs("codex")]), declaredByCaller: true as const };
    expect(detectAgentPr(facts)).toEqual({ ...DECLARED, evidence: ["caller-declared"], agentHint: null });
  });

  it("check() applies P11 to a person's pull request with the trailer, in fixed words, and not without it", async () => {
    const declared = await checked(person([message("pharn-loop-squash-planned.txt")]));
    expect(declared.meta?.isAgentPr).toBe(true);
    expect(declared.meta?.agentHint).toBe("codex");
    const text = declared.messages.find((m) => m.code === "POLICY_P11")?.text ?? "";
    expect(text.endsWith(" It counts as an agent PR by: a commit's Pharn-Agent trailer."), text).toBe(true);

    const human = await checked(person(["Add retry\n"]));
    expect(human.meta?.isAgentPr).toBe(false);
    expect(human.messages.map((m) => m.code)).not.toContain("POLICY_P11");
  });

  it("check() finds P11, P13, P14 and P16 for every declared agent, in reports equal but for meta.agentHint", async () => {
    // Two files over a cap of one (P14): a protected path (P11) and agent settings that gain an allow rule (P13). The run
    // has no task contract (P16).
    const agents: PolicyDocument["agents"] = { protected_paths: ["src/**"], max_files: 1, task_contract: "block" };
    const settings = ".claude/settings.json";
    const settingsAt = (name: string) => ({
      files: [{ path: settings, text: fixture(`policy-rules/p13/settings/${name}.json.txt`) }],
      dropped: [],
    });
    const paths = ["src/a.ts", settings];
    const change: Partial<TextCheckInput> = {
      diff: { parsed: paths.map((path) => ({ path, oldPath: path, status: "modified" as const, addedLines: [3] })) },
      repoFiles: ["AGENTS.md", ...paths],
      selfModificationSources: { base: settingsAt("base"), head: settingsAt("allow-grew") },
    };
    const reports = [];
    for (const id of [...KNOWN_AGENTS.map((a) => a.hint), "acme-coder"]) {
      const report = await checked(person([declaredAs(id)]), agents, change);
      const rules = (report.policy?.violations ?? []).map((v) => v.id);
      expect(rules, id).toEqual(["P11", "P13", "P14", "P16"]);
      reports.push({ ...report, meta: { ...report.meta, agentHint: null } });
    }
    for (const report of reports) expect(report).toEqual(reports[0]);
  });

  it("the trailer's text never reaches the report or the comment", async () => {
    const report = await checked(person([declaredAs("zq-sentinel-agent")]));
    expect(report.meta?.isAgentPr).toBe(true);
    expect(report.meta?.agentHint).toBeNull();
    expect(JSON.stringify(report)).not.toContain("zq-sentinel");
    expect(renderMarkdown(report)).not.toContain("zq-sentinel");
  });
});
