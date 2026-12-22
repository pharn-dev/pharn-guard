import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/render/markdown.js";
import { appPolicy, p16Policy, runP16, UNUSABLE } from "./p16-run.js";

// P16 (CORE-477) in the comment: the Policy section shows the violation with its hint, and Messages does not repeat it.

const section = (markdown: string, title: string) =>
  new RegExp(`### [^\\n]*${title}[^\\n]*\\n\\n([\\s\\S]*?)\\n\\n(?:###|<sub>)`).exec(markdown)?.[1] ?? "";

describe("P16 in the comment", () => {
  const markdown = renderMarkdown(runP16({ policy: appPolicy(p16Policy("block")), contract: UNUSABLE }));

  it("shows the violation and its hint in the Policy section", () => {
    const policy = section(markdown, "📜 Policy");
    expect(policy).toContain("agent PR has no usable task contract: the block in its description cannot be used");
    expect(policy).toContain("Hint: Ask a person which task this pull request is for");
  });

  it("the hint ends with where a fix of an incident is described (CORE-481)", () => {
    expect(section(markdown, "📜 Policy")).toContain(
      "(docs/checks/spec.md). Fix of an incident: docs/unattended-fixes.md.",
    );
  });

  it("does not repeat POLICY_P16 in Messages, and keeps what is wrong with the block there", () => {
    const messages = section(markdown, "💬 Messages");
    expect(messages).not.toContain("POLICY_P16");
    expect(messages).not.toContain("requires an agent pull request to carry");
    expect(messages).toContain(
      "The task contract block in the pull request description cannot be used (it is not JSON)",
    );
    expect(messages).toContain("The org policy requires a task contract (P16), so this fails the check.");
  });
});
