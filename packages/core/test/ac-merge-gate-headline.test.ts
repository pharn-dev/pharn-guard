import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// readme-merge-gate-no-id-token-2 (CORE-416), AC-2. README.md and the pages that took its detail are read as text inside
// the test body, CRLF folded to LF; nothing the build adds is loaded while this file loads.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HEADLINE = "The merge gate for agent-written pull requests.";
const PARAGRAPH_PHRASES = [
  "fails the check",
  "deletes or skips a test",
  "loosens the test runner",
  "too many lines your tests never run",
] as const;
const GOOD_TO_KNOW_PHRASES = [
  "No language model",
  "lcov or Cobertura",
  "A reviewer who is not the author can accept a blocked test change with a label",
] as const;
const MORE_CHECKS_WORDS = [
  "secrets",
  "stale",
  "prompt-injection",
  "flaky",
  "dependency",
  "org policy",
  "agent setup",
] as const;

const read = (path: string) => readFileSync(`${ROOT}${path}`, "utf8").replace(/\r\n/g, "\n");
const fold = (text: string) => text.replace(/\s+/g, " ").trim();

/** The lines of the section whose heading line is `heading`, up to, not including, the next `## ` heading. */
function sectionOf(lines: readonly string[], heading: (line: string) => boolean, what: string): string[] {
  const at = lines.findIndex(heading);
  expect(at, `${what}: the section heading`).toBeGreaterThanOrEqual(0);
  let end = at + 1;
  while (end < lines.length && !(lines[end] as string).startsWith("## ")) end++;
  return lines.slice(at, end);
}

describe("the README leads with the merge gate", () => {
  it("AC-2: the README headline and paragraph name what fails the check, its short list names the sign-off and that no model is involved, the quick start says what leaves the job and gives the status in one line, and the checks page has Diff coverage, Test integrity and More checks", () => {
    const readmeText = read("README.md");
    const readme = readmeText.split("\n");

    // (1) The first non-blank line after `# Pharn Guard` is the headline.
    const title = readme.findIndex((line) => /^#\s+Pharn Guard\s*$/.test(line));
    expect(title, "README.md: the `# Pharn Guard` title").toBeGreaterThanOrEqual(0);
    let at = title + 1;
    while (at < readme.length && (readme[at] as string).trim() === "") at++;
    expect(readme[at], "README.md: the headline").toBe(`**${HEADLINE}**`);

    // (2) The paragraph right before ## Start: its consecutive non-blank lines, joined with spaces.
    at = readme.indexOf("## Start");
    expect(at, "README.md: ## Start").toBeGreaterThan(title);
    at -= 2;
    while (at > 0 && (readme[at - 1] as string).trim() !== "") at--;
    const paragraphLines: string[] = [];
    while (at < readme.length && (readme[at] as string).trim() !== "") {
      paragraphLines.push(readme[at] as string);
      at++;
    }
    const paragraph = fold(paragraphLines.join(" "));
    for (const phrase of PARAGRAPH_PHRASES) {
      expect(paragraph, `the headline paragraph says "${phrase}"`).toContain(phrase);
    }
    const known = fold(sectionOf(readme, (line) => line === "## Good to know", "README.md ## Good to know").join(" "));
    for (const phrase of GOOD_TO_KNOW_PHRASES) {
      expect(known, `## Good to know says "${phrase}"`).toContain(phrase);
    }
    expect(fold(read("docs/README.md")), "the docs index says no account is needed").toContain("no account");
    const page = read("docs/quick-start.md").split("\n");
    const leaves = sectionOf(page, (line) => line === "## What leaves the job", "docs/quick-start.md");
    expect(fold(leaves.join(" ")), "the quick start says that the report stays in the job").toContain(
      "The report stays in the job",
    );
    const sentences = fold(page.join(" ")).split(/(?<=[.!?])\s+/);
    const signOff = sentences.filter((sentence) => /can accept/.test(sentence));
    expect(signOff.length, "a sentence of the quick start names the sign-off").toBeGreaterThan(0);
    for (const sentence of signOff) {
      expect(sentence, "the sign-off sentence is scoped to test integrity").toContain("test-integrity");
    }

    // (3) No status blockquote in the README; one status line under the quick start's workflow.
    expect(
      readme.filter((line) => line.startsWith("> **Status:**")),
      "README.md: status blockquote lines",
    ).toEqual([]);
    const lines = sectionOf(
      page,
      (line) => line === "## What the lines do",
      "docs/quick-start.md ## What the lines do",
    );
    const preOne = lines.filter((line) => line.includes("pre-1.0"));
    expect(preOne, "docs/quick-start.md: lines naming pre-1.0").toHaveLength(1);
    const status = preOne[0] as string;
    expect(status).toMatch(/latest release is `v\d+\.\d+\.\d+`/);
    expect(status).toContain("](RELEASING.md#inputs-outputs-and-message-codes)");

    // (4) What it checks: Diff coverage and Test integrity; then More checks, one line with a link per other check.
    const checksPage = read("docs/checks/README.md").split("\n");
    const checks = sectionOf(
      checksPage,
      (line) => line === "## What it checks",
      "docs/checks/README.md ## What it checks",
    );
    const subheadings = checks.filter((line) => line.startsWith("### "));
    expect(subheadings, "docs/checks/README.md: the ### headings of ## What it checks").toEqual([
      "### Diff coverage",
      "### Test integrity",
    ]);
    const afterChecks = checksPage.indexOf("## What it checks") + checks.length;
    expect(checksPage[afterChecks], "docs/checks/README.md: the heading after ## What it checks").toBe(
      "## More checks",
    );

    const more = sectionOf(checksPage, (line) => line === "## More checks", "docs/checks/README.md ## More checks");
    const body = more.slice(1);
    expect(
      body.filter((line) => line.startsWith("### ")),
      "docs/checks/README.md ## More checks: ### headings",
    ).toEqual([]);
    expect(
      body.filter((line) => /^\s+\S/.test(line)),
      "docs/checks/README.md ## More checks: indented continuation lines",
    ).toEqual([]);
    const items = body.filter((line) => line.startsWith("- "));
    // One less since CORE-1927: the upload to the closed pharn.dev app is gone.
    expect(items, "docs/checks/README.md ## More checks: list items").toHaveLength(7);
    body.forEach((line, i) => {
      if (!line.startsWith("- ")) return;
      const next = body[i + 1];
      expect(
        next === undefined || next.trim() === "" || next.startsWith("- "),
        `the More checks item "${line}" is one physical line`,
      ).toBe(true);
    });
    for (const item of items) expect(item, `the More checks item "${item}" has a link`).toContain("](");
    const together = items.join("\n").toLowerCase();
    for (const word of MORE_CHECKS_WORDS) {
      expect(together, `the More checks items name "${word}"`).toContain(word);
    }
  });
});
