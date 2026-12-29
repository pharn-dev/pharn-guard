import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// readme-merge-gate-no-id-token-2 (CORE-417), AC-1. The README, the quick start, the example workflows and the policy page are read
// as text inside the test body, CRLF folded to LF; nothing the build adds is loaded while this file loads. Since CORE-1927
// nothing needs `id-token: write`: the org policy is a file of the repository, and the upload is gone.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const EXAMPLES = ["vitest", "jest", "pytest", "dotnet", "cargo"] as const;
const ID_TOKEN_KEY = /^\s*id-token:\s*write\b/;

const linesOf = (path: string) => readFileSync(`${ROOT}${path}`, "utf8").replace(/\r\n/g, "\n").split("\n");
const fold = (text: string) => text.replace(/\s+/g, " ").trim();

/** The lines of a section: from the line for which `start` holds up to, not including, the next `## ` heading. */
function sectionOf(lines: readonly string[], start: (line: string) => boolean, what: string): string[] {
  const at = lines.findIndex(start);
  expect(at, `${what}: the section heading`).toBeGreaterThanOrEqual(0);
  let end = at + 1;
  while (end < lines.length && !(lines[end] as string).startsWith("## ")) end++;
  return lines.slice(at, end);
}

/** The first `yaml` fence in some lines: its opening index, closing index and the lines between them. */
function firstYamlFence(lines: readonly string[], what: string): { open: number; close: number; body: string[] } {
  const open = lines.findIndex((line) => line.trim().startsWith("```yaml"));
  expect(open, `${what}: a yaml fence`).toBeGreaterThanOrEqual(0);
  const close = lines.findIndex((line, i) => i > open && line.trim().startsWith("```"));
  expect(close, `${what}: the yaml fence is closed`).toBeGreaterThan(open);
  return { open, close, body: lines.slice(open + 1, close) };
}

/** Every `yaml` fence in some lines, as the lines between its opening and closing lines. */
function yamlFences(lines: readonly string[]): string[][] {
  const fences: string[][] = [];
  let i = 0;
  while (i < lines.length) {
    if ((lines[i] as string).trim().startsWith("```yaml")) {
      let end = i + 1;
      while (end < lines.length && !(lines[end] as string).trim().startsWith("```")) end++;
      fences.push(lines.slice(i + 1, end));
      i = end + 1;
    } else {
      i++;
    }
  }
  return fences;
}

/** Whether a yaml fence is a complete workflow that names a policy file and grants no `id-token: write`. */
function isOptInWorkflow(body: readonly string[]): boolean {
  const hasOn = body.some((line) => /^on:/.test(line));
  const hasJobs = body.some((line) => /^jobs:/.test(line));
  const hasUses = body.some((line) => /uses: pharn-dev\/pharn-guard@/.test(line));
  const names = body.some((line) => /^\s+policy: file:\S/.test(line));
  return hasOn && hasJobs && hasUses && names && !body.some((line) => ID_TOKEN_KEY.test(line));
}

/** An example's header comment: its leading `#` lines, each without the `#` and its spaces, joined with spaces. */
function headerComment(lines: readonly string[]): string {
  const header: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("#")) break;
    header.push(line.replace(/^#+\s*/, ""));
  }
  return fold(header.join(" "));
}

describe("a first run grants no id-token: write; the org policy is opt-in", () => {
  it("AC-1: no first-run snippet has an id-token: write line, the example headers name the opt-in, the docs index links policy.md, and that page shows a complete workflow with a policy file", () => {
    const firstRun = [
      ["README.md", "## Start"],
      ["docs/quick-start.md", "## The workflow"],
    ] as const;

    // (1) No first-run snippet has an `id-token: write` key line (a comment that names it is allowed).
    for (const [path, heading] of firstRun) {
      const section = sectionOf(linesOf(path), (line) => line === heading, `${path} ${heading}`);
      const fence = firstYamlFence(section, `${path} ${heading}`);
      const keys = fence.body.filter((line) => ID_TOKEN_KEY.test(line));
      expect(keys, `${path}: id-token: write key lines`).toEqual([]);
    }
    for (const name of EXAMPLES) {
      const example = linesOf(`examples/workflows/${name}.yml`);
      const keys = example.filter((line) => ID_TOKEN_KEY.test(line));
      expect(keys, `examples/workflows/${name}.yml: id-token: write key lines`).toEqual([]);

      // (2) Its header comment says the org policy is opt-in, is a file and is described in docs/policy.md.
      const header = headerComment(example);
      expect(header, `examples/workflows/${name}.yml header names opt-in`).toContain("opt-in");
      expect(header, `examples/workflows/${name}.yml header names the policy file`).toContain("policy: file:");
      expect(header, `examples/workflows/${name}.yml header names docs/policy.md`).toContain("docs/policy.md");
    }

    // (3) The README links the docs index, and the index links the policy page.
    expect(linesOf("README.md").some((line) => line.includes("](docs/README.md)"))).toBe(true);
    expect(linesOf("docs/README.md").some((line) => line.includes("](policy.md)"))).toBe(true);

    // (4) docs/policy.md holds a complete workflow that names a policy file and grants nothing more.
    const fences = yamlFences(linesOf("docs/policy.md"));
    expect(fences.some(isOptInWorkflow), "docs/policy.md: a complete yaml workflow with a policy file").toBe(true);
  });
});
