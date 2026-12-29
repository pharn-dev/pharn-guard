import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { requiredDeps } from "../../node-io/test/required-deps.js";
import { type ActionDeps, run } from "../src/run.js";

// The prompt-injection scan on the diff text of GitHub's compare API (no base in the checkout): links, submodules and
// encodings are judged from that text as from a local diff. There is no second diff, so a file renamed into the scan's
// scope cannot be read, and the run says so.

const fixture = (path: string) => readFileSync(new URL(`../../../fixtures/${path}`, import.meta.url), "utf8");
const CODE = "INJECTION_TEXT_UNSCANNED";

const refuse = async () => {
  throw new Error("no other GitHub API call in this test");
};

/** With `tree`, a run in PR-number mode: the files and their modes are GitHub's tree of the head, not the checkout's. */
async function compared(diff: string, tree?: Awaited<ReturnType<ActionDeps["api"]["listTree"]>>) {
  const inputs: Record<string, string> =
    tree === undefined ? {} : { "pr-number": "7", "head-sha": "b".repeat(40), "github-token": "t" };
  const workspace = "/home/runner/work/demo/demo";
  const git: string[][] = [];
  const deps: ActionDeps = {
    ...requiredDeps(() => deps),
    getInput: (name) => ({ "coverage-file": "coverage/lcov.info", comment: "false", ...inputs })[name] ?? "",
    context:
      tree === undefined
        ? {
            eventName: "pull_request",
            sha: "merge000",
            payload: { pull_request: { number: 7, base: { sha: "a".repeat(40) }, head: { sha: "b".repeat(40) } } },
          }
        : { eventName: "workflow_run", sha: "c".repeat(40), payload: {} },
    workspace,
    tempDir: "/tmp/runner",
    api: {
      compareDiff: async () => diff,
      getPullRequest: async () => ({ baseSha: "a".repeat(40), headSha: "b".repeat(40) }),
      getPullRequestSignoff: refuse,
      listPullRequestCommits: refuse,
      listIssueEvents: refuse,
      removeLabel: refuse,
      listTree: async () => tree ?? refuse(),
      viewerLogin: async () => null,
      listComments: refuse,
      createComment: refuse,
      updateComment: refuse,
      deleteComment: refuse,
    },
    git: async (args) => {
      git.push(args);
      if (args[0] === "ls-files") return "AGENTS.md\0notes.txt\0";
      throw new Error("fatal: bad object");
    },
    readFile: async (path) =>
      path === resolve(workspace, "coverage/lcov.info") ? fixture("golden/coverage.info") : null,
    listDir: async () => {
      throw new Error("no directory listing in this test");
    },
    writeFile: async () => {},
    resolvePath: (...segments) => resolve(...segments),
    info: () => {},
    warning: () => {},
    notice: () => {},
    setOutput: () => {},
    setFailed: () => {},
    writeSummary: async () => {},
  };
  const report = await run(deps);
  if (report === undefined || report === null) throw new Error("no report");
  expectValidReport(report);
  expect(git.filter((args) => args[0] === "diff")).toEqual([]);
  return { verdict: report.verdict, unscanned: report.messages.filter((m) => m.code === CODE) };
}

const added = (path: string, mode: string, line: string) =>
  `diff --git a/${path} b/${path}\nnew file mode ${mode}\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;
const renamed = (from: string, to: string) =>
  `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;

describe("text the diff does not show, with the diff of the compare API", () => {
  it.each([
    ["a link", added("CLAUDE.md", "120000", "notes.txt"), "CLAUDE.md", "a symbolic link leads to"],
    [
      "a submodule",
      added(".claude/rules", "160000", `Subproject commit ${"a".repeat(40)}`),
      ".claude/rules",
      "commit id",
    ],
    [
      "an encoding",
      added(".gitattributes", "100644", "*.md working-tree-encoding=UTF-16"),
      ".gitattributes",
      "working-tree-encoding",
    ],
    ["a rename into the scope", renamed("README", "README.md"), "README.md", "check out with `fetch-depth: 0`"],
  ])("fails for %s", async (_name, diff, path, words) => {
    const { verdict, unscanned } = await compared(diff);
    expect(verdict).toBe("fail");
    expect(unscanned.map((m) => m.level)).toEqual(["error"]);
    expect(unscanned[0]?.text).toContain(` to \`${path}\`: `);
    expect(unscanned[0]?.text).toContain(words);
  });

  it.each([
    ["a link to AGENTS.md", added("CLAUDE.md", "120000", "AGENTS.md")],
    ["a rename between two files in scope", renamed("docs/old.md", "docs/new.md")],
    ["a submodule elsewhere", added("vendor/lib", "160000", `Subproject commit ${"a".repeat(40)}`)],
  ])("stays silent for %s", async (_name, diff) => {
    expect((await compared(diff)).unscanned).toEqual([]);
  });
});

describe("links of an earlier change, in PR-number mode", () => {
  const FILES = ["AGENTS.md", "shared/skills/x/SKILL.md", "shared/skills/y/SKILL.md"];
  const tree = (path: string, mode: "symlink" | "submodule") => ({
    // GitHub's tree lists a link among the files, and a submodule as an entry of its own kind.
    paths: mode === "symlink" ? [...FILES, path] : FILES,
    truncated: false,
    links: new Map([[path, mode]]),
  });

  it.each([
    ["a link to a directory that holds a submodule", "../shared/skills", tree("shared/skills/z", "submodule")],
    ["a link to a submodule", "../shared/more", tree("shared/more", "submodule")],
    ["a link to a link", "../shared/more", tree("shared/more", "symlink")],
  ])("fails for %s", async (_name, target, listed) => {
    const { verdict, unscanned } = await compared(added(".claude/skills", "120000", target), listed);
    expect([verdict, unscanned.map((m) => m.level)]).toEqual(["fail", ["error"]]);
    expect(unscanned[0]?.text).toContain(" to `.claude/skills`: ");
  });

  it("stays silent when the linked directory holds files only", async () => {
    for (const listed of [{ paths: FILES, truncated: false }, tree("shared/other", "submodule")]) {
      expect((await compared(added(".claude/skills", "120000", "../shared/skills"), listed)).unscanned).toEqual([]);
    }
  });
});
