import { describe, expect, it } from "vitest";
import type { PolicyDocument } from "../src/policy/types.js";
import { filePolicy, messagesOf, NO_BLOCK, type P16Run, p16Finding, p16Policy, runP16, UNUSABLE } from "./p16-run.js";

// P16's exemptions (`agents.task_contract_exempt`, CORE-477): a change needs no contract when the diff is there, is not
// empty, and every path of it, a rename's old one too, matches a glob the policy names. Paths only, never content.

const BLOCK = p16Policy("block");
const severity = (diff: P16Run["diff"], document: PolicyDocument = BLOCK) =>
  p16Finding(runP16({ policy: filePolicy(document), ...(diff === undefined ? {} : { diff }) }))?.[0];
const exempting = (...globs: string[]): PolicyDocument => ({
  version: 1,
  agents: { task_contract: "block", task_contract_exempt: globs },
});

describe("P16 exemptions", () => {
  it("exempts a change whose every path matches: docs, and a dependency bump with the manifest at the root", () => {
    expect(severity("docs-only")).toBeUndefined();
    expect(severity("dependency-bump")).toBeUndefined();
    // Two globs may share the paths between them.
    expect(severity("docs-and-code", exempting("docs/**", "src/a.ts"))).toBeUndefined();
  });

  it("does not exempt a change with one path outside the globs", () => {
    expect(severity("docs-and-code")).toBe("block");
    expect(severity("code")).toBe("block");
    expect(severity("dependency-bump", exempting("package.json", "pnpm-lock.yaml"))).toBe("block");
  });

  it("asks both paths of a rename: code cannot leave docs/, or be moved into it", () => {
    expect(severity("rename-out-of-docs")).toBe("block");
    expect(severity("rename-into-docs")).toBe("block");
    expect(severity("rename-into-docs", exempting("docs/**", "src/**"))).toBeUndefined();
  });

  it("is no exemption without a diff, for an empty diff or with no list", () => {
    expect(severity({ unavailable: "git diff failed" })).toBe("block");
    expect(severity({ text: "" })).toBe("block");
    expect(severity({ text: "" }, exempting("**"))).toBe("block");
    expect(severity("docs-only", exempting())).toBe("block");
    expect(severity("docs-only", p16Policy("rules-key"))).toBe("block");
  });

  it("is tested before the contract: one that cannot be used stays the warning it is without P16", () => {
    for (const contract of [UNUSABLE, { source: "none", reason: "description-unreadable" }, NO_BLOCK] as const) {
      const report = runP16({ policy: filePolicy(BLOCK), diff: "docs-only", contract });
      expect(p16Finding(report)).toBeUndefined();
      expect(report.messages.filter((m) => m.level === "error")).toEqual([]);
    }
    const unusable = runP16({ policy: filePolicy(BLOCK), diff: "docs-only", contract: UNUSABLE });
    expect(messagesOf(unusable, "TASK_CONTRACT_UNUSABLE")).toMatchObject([{ level: "warn" }]);
  });
});
