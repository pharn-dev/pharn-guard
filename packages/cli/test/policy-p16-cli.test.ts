import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectValidReport } from "../../core/test/schema.js";
import { EXIT_FAIL, EXIT_OK, main } from "../src/main.js";
import { nodeDeps } from "../src/nodeDeps.js";
import { fixture } from "./fake-deps.js";

// CORE-477 (P16) in the CLI, over a real temporary repository: `--agent-pr` declares the agent pull request and
// `--task-contract` gives the contract, which may lie outside the repository. Without a file the rule is not judged.

const POLICY = "policy/org.json";
const policyFixture = (name: string) => fixture(`policy-rules/p16/policy-${name}.json`);

let root: string;
/** A folder outside the repository, with the caller's contract files. */
let outside: string;

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
/** A branch from main that changes src/a.ts and whatever else is given. */
function branch(name: string, files: Record<string, string> = {}): void {
  git("checkout", "-q", "-b", name, "main");
  for (const [path, text] of Object.entries({ "src/a.ts": `export const a = "${name}";\n`, ...files })) {
    put(root, path, text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", name);
}

beforeAll(() => {
  // realpath: on macOS tmpdir() is behind a symlink, while git reports physical paths.
  root = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-p16-repo-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-p16-caller-")));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");
  put(root, "src/a.ts", "export const a = 1;\n");
  put(root, "task-contract.json", fixture("task-contract/valid/whole.json"));
  put(root, POLICY, policyFixture("block"));
  put(root, "policy/sc02.json", JSON.stringify({ version: 1, spec: { signals: { SC02: "warn" } } }));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  branch("feature");
  // Edits the policy file: the rule is off, and everything is exempt.
  const loosened = { version: 1, agents: { task_contract: "off", task_contract_exempt: ["**"] } };
  branch("loosened", { [POLICY]: JSON.stringify(loosened) });
  put(outside, "valid.json", fixture("task-contract/valid/whole.json"));
  put(outside, "reference.json", fixture("task-contract/valid/reference.json"));
  put(outside, "broken.json", "{");
}, 60_000);

afterAll(() => {
  for (const dir of [root, outside]) rmSync(dir, { recursive: true, force: true });
});

async function cli(args: string[], options: { branch?: string; policy?: string } = {}) {
  git("checkout", "-q", options.branch ?? "feature");
  const deps = nodeDeps(root);
  let out = "";
  let err = "";
  deps.stdout = (text) => {
    out += text;
  };
  deps.stderr = (text) => {
    err += text;
  };
  const opened: string[] = [];
  const { readFile } = deps;
  deps.readFile = (path) => {
    opened.push(path);
    return readFile(path);
  };
  const code = await main(
    ["check", "--base", "main", "--format", "json", "--policy-file", options.policy ?? POLICY, ...args],
    deps,
  );
  expect(code, err).not.toBe(2);
  const report = JSON.parse(out) as Report;
  expectValidReport(report);
  return {
    code,
    opened,
    p16: (report.policy?.violations ?? []).filter((v) => v.id === "P16").map((v) => [v.severity, v.detail]),
    contractMessages: report.messages.filter((m) => m.code.startsWith("TASK_CONTRACT_")).map((m) => [m.level, m.code]),
    ignored: report.messages.find((m) => m.code === "POLICY_OVERRIDE_IGNORED")?.text ?? "",
  };
}
const contract = (name: string) => ["--agent-pr", "--task-contract", join(outside, name)];

describe("cli: P16", { timeout: 60_000 }, () => {
  it("a valid file outside the repository meets it", async () => {
    const { code, p16 } = await cli(contract("valid.json"));
    expect([code, p16]).toEqual([EXIT_OK, []]);
  });

  it("a file that cannot be used, or only names a task, fails under block", async () => {
    const broken = await cli(contract("broken.json"));
    expect(broken.p16).toEqual([
      ["block", "agent PR has no usable task contract: the file the caller named cannot be used"],
    ]);
    expect(broken.contractMessages).toEqual([["error", "TASK_CONTRACT_UNUSABLE"]]);
    expect(broken.code).toBe(EXIT_FAIL);
    const reference = await cli(contract("reference.json"));
    expect(reference.p16).toEqual([
      ["block", "agent PR has no usable task contract: the file names only a task id, and the CLI asks nobody"],
    ]);
    expect(reference.code).toBe(EXIT_FAIL);
  });

  it("without a file one note says it was not judged, and a committed contract is not opened", async () => {
    const { code, p16, contractMessages, opened } = await cli(["--agent-pr"]);
    expect([code, p16]).toEqual([EXIT_OK, []]);
    // The policy asks for neither SC02 nor SC03, so their notes stay out.
    expect(contractMessages).toEqual([["info", "TASK_CONTRACT_UNAVAILABLE"]]);
    expect(opened.filter((path) => path.includes("task-contract"))).toEqual([]);
  });

  it("without --agent-pr nothing is said", async () => {
    const { code, p16, contractMessages } = await cli([]);
    expect([code, p16, contractMessages]).toEqual([EXIT_OK, [], []]);
  });

  it("a policy that asks only for SC02 keeps its own note and gives none of P16's", async () => {
    const { contractMessages } = await cli(["--agent-pr"], { policy: "policy/sc02.json" });
    expect(contractMessages).toEqual([["info", "TASK_CONTRACT_TESTS_NOT_CHECKED"]]);
  });

  it("a branch that switches the rule off in the policy file is judged by the base's copy", async () => {
    const { code, p16, ignored } = await cli(contract("broken.json"), { branch: "loosened" });
    expect(p16).toEqual([["block", "agent PR has no usable task contract: the file the caller named cannot be used"]]);
    expect(ignored).toContain("agents.task_contract, agents.task_contract_exempt");
    expect(code).toBe(EXIT_FAIL);
  });
});
