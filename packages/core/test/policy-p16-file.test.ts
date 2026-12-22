import { describe, expect, it } from "vitest";
import type { DiffFile } from "../src/diff/unified.js";
import type { PolicyFileBase } from "../src/policy/agents.js";
import type { PolicyDocument } from "../src/policy/types.js";
import {
  baseCopy,
  contractFrom,
  filePolicy,
  looserOf,
  messagesOf,
  PERSON,
  POLICY_PATH,
  p16Finding,
  p16Policy,
  runP16,
} from "./p16-run.js";

// P16 under a `file:` policy the pull request edits (CORE-477): the stricter level of the two copies applies, only the
// exemptions both name count, and each looser setting is named. A merge-base copy that cannot be read: `block` with no
// exemption when the pull request's copy sets the rule; otherwise P16 is silent and P09 fails the run.

const BLOCK = p16Policy("block");
const NO_KEY = p16Policy("no-key");
const agents = (value: PolicyDocument["agents"] | undefined): PolicyDocument => ({
  version: 1,
  ...(value === undefined ? {} : { agents: value }),
});
const edited = (...paths: string[]): { parsed: DiffFile[] } => ({
  parsed: paths.map((path) => ({ path, oldPath: path, status: "modified", addedLines: [1] })),
});
const run = (head: PolicyDocument, base: PolicyFileBase, paths: string[] = [POLICY_PATH, "docs/a.md"]) =>
  runP16({ policy: filePolicy(head), base, diff: edited(...paths) });
const p09Fails = (report: ReturnType<typeof run>) =>
  messagesOf(report, "POLICY_P09").some((m) => m.level === "error") && report.verdict === "fail";

describe("P16, an edited policy file whose merge-base copy was read", () => {
  it("cannot be switched off, lowered or deleted", () => {
    const exempt = BLOCK.agents?.task_contract_exempt as string[];
    const heads: [PolicyDocument, string[]][] = [
      [agents({ task_contract: "off", task_contract_exempt: exempt }), ["agents.task_contract"]],
      [agents({ task_contract: "warn", task_contract_exempt: exempt }), ["agents.task_contract"]],
      [agents({ task_contract_exempt: exempt }), ["agents.task_contract"]],
      [agents(undefined), ["agents.task_contract"]],
    ];
    for (const [head, looser] of heads) {
      const report = run(head, baseCopy(BLOCK));
      expect(p16Finding(report)).toEqual(["block", "its description holds no pharn-task-contract block"]);
      expect(looserOf(report)).toEqual(looser);
    }
    const byRule = run(agents(undefined), baseCopy(p16Policy("rules-key")));
    expect(p16Finding(byRule)?.[0]).toBe("block");
    expect(looserOf(byRule)).toEqual(["policy.rules.P16"]);
  });

  it("can be raised, with nothing named", () => {
    const report = run(agents({ task_contract: "block" }), baseCopy(p16Policy("warn")));
    expect(p16Finding(report)?.[0]).toBe("block");
    expect(looserOf(report)).toEqual([]);
  });

  it("applies an exemption only when both copies name it, and names an added one", () => {
    const list = (...globs: string[]) => agents({ task_contract: "block", task_contract_exempt: globs });
    const added = run(list("**"), baseCopy(list("docs/**")), ["docs/a.md"]);
    expect(p16Finding(added)?.[0]).toBe("block");
    expect(looserOf(added)).toEqual(["agents.task_contract_exempt"]);
    // The base names no exemption at all, or does not set the rule: an added list still waits for the merge.
    for (const base of [agents({ task_contract: "block" }), NO_KEY]) {
      const report = run(list("**"), baseCopy(base));
      expect(p16Finding(report)?.[0]).toBe("block");
      expect(looserOf(report)).toEqual(["agents.task_contract_exempt"]);
    }
    const kept = run(list("docs/**", "**"), baseCopy(list("docs/**")), ["docs/a.md"]);
    expect(p16Finding(kept)).toBeUndefined();
    // One removed, and the whole list removed, count at once and are no looser setting.
    for (const head of [list("src/b.ts"), agents({ task_contract: "block" })]) {
      const report = run(head, baseCopy(list("docs/**", "src/b.ts")), ["docs/a.md"]);
      expect(p16Finding(report)?.[0]).toBe("block");
      expect(looserOf(report)).toEqual([]);
    }
  });
});

describe("P16, a policy file with no merge-base copy to read", () => {
  it("absent there (the pull request adds it): the pull request's copy applies as it is", () => {
    const base: PolicyFileBase = { kind: "absent" };
    expect(p16Finding(run(BLOCK, base))?.[0]).toBe("block");
    expect(p16Finding(run(p16Policy("warn"), base))?.[0]).toBe("warn");
    expect(p16Finding(run(p16Policy("warn"), base, ["docs/a.md"]))).toBeUndefined();
  });

  const UNREADABLE: PolicyFileBase = { kind: "unreadable" };
  const WORDS =
    "; the policy file is edited and unreadable at the merge base, so P16 applies at block with no exemption";

  it("unreadable, and the pull request's copy sets the rule at any level: block, with no exemption", () => {
    const wide = (task_contract: "info" | "warn" | "block") => agents({ task_contract, task_contract_exempt: ["**"] });
    for (const head of [wide("info"), wide("warn"), wide("block")]) {
      const report = run(head, UNREADABLE);
      expect(p16Finding(report)).toEqual(["block", `its description holds no pharn-task-contract block${WORDS}`]);
      expect(p09Fails(report)).toBe(true);
    }
    // A contract in use still meets it.
    const met = runP16({
      policy: filePolicy(wide("info")),
      base: UNREADABLE,
      diff: edited(POLICY_PATH),
      contract: contractFrom("description"),
    });
    expect(p16Finding(met)).toBeUndefined();
  });

  it("unreadable, and the pull request's copy does not set it or says off: P16 is silent and P09 fails the run", () => {
    for (const head of [NO_KEY, agents({ task_contract: "off" })]) {
      for (const facts of [undefined, PERSON]) {
        const report = runP16({
          policy: filePolicy(head),
          base: UNREADABLE,
          diff: edited(POLICY_PATH),
          contract: null,
          ...(facts === undefined ? {} : { facts }),
        });
        expect(p16Finding(report)).toBeUndefined();
        expect(p09Fails(report)).toBe(true);
      }
    }
  });

  it("unreadable, and the file is not edited: the pull request's copy is the base's, so its settings apply", () => {
    expect(p16Finding(run(BLOCK, UNREADABLE, ["docs/a.md"]))).toBeUndefined();
    expect(p16Finding(run(p16Policy("warn"), UNREADABLE, ["src/a.ts"]))?.[0]).toBe("warn");
  });
});
