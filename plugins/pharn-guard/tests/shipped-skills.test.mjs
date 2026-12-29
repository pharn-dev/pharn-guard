// The Skills CLI offers every SKILL.md it finds in this repository, except a skill under .agents/skills/ that
// skills-lock.json lists as installed from elsewhere. So besides those, only the product skills under
// plugins/<plugin>/skills/<name>/ may be tracked, and docs/agent-skills.md names them (CORE-209, CORE-1922).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..", "..", "..");
const SHIPPED = /^plugins\/[^/]+\/skills\/([^/]+)\/SKILL\.md$/;
const INSTALLED = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/;

function trackedFiles(cwd) {
  return execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).split("\0").filter(Boolean);
}

// Skill names in the first column of the skill table of docs/agent-skills.md.
function documentedSkills(doc) {
  return [...doc.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((match) => match[1]);
}

// Problems with the tracked paths: a SKILL.md that is neither a product skill nor a locked install, a locked install
// with a product skill's name, or a skill name set that differs from the documented one.
function skillProblems(paths, expected, installed) {
  const problems = [];
  const names = [];
  for (const path of paths) {
    if (path !== "SKILL.md" && !path.endsWith("/SKILL.md")) continue;
    const shipped = SHIPPED.exec(path);
    const locked = INSTALLED.exec(path);
    if (shipped) names.push(shipped[1]);
    else if (!(locked && installed.includes(locked[1])))
      problems.push(`SKILL.md outside plugins/<plugin>/skills/<name>/: ${path}`);
  }
  for (const name of installed) if (expected.includes(name)) problems.push(`product skill in skills-lock.json: ${name}`);
  for (const name of names) if (!expected.includes(name)) problems.push(`skill not in docs/agent-skills.md: ${name}`);
  for (const name of expected) if (!names.includes(name)) problems.push(`documented skill not tracked: ${name}`);
  return problems;
}

const expected = documentedSkills(readFileSync(join(root, "docs/agent-skills.md"), "utf8"));
const installed = Object.keys(JSON.parse(readFileSync(join(root, "skills-lock.json"), "utf8")).skills);

test("docs/agent-skills.md names the 5 product skills", () => {
  assert.equal(expected.length, 5);
  assert.ok(expected.includes("pharn-guard-install"));
});

test("only the documented product skills and the locked installs are tracked", () => {
  assert.deepEqual(skillProblems(trackedFiles(root), expected, installed), []);
});

test("a stray SKILL.md, a missing skill, an unlisted skill or a locked product skill fails the check", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "shipped-skills-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init", "--quiet");
  for (const path of [
    "plugins/pharn-guard/skills/pharn-guard-fix/SKILL.md",
    ".agents/skills/x/SKILL.md",
    ".agents/skills/locked/SKILL.md",
    "plugins/pharn-guard/skills/extra/SKILL.md",
  ]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "---\nname: test\n---\n");
  }
  git("add", ".");
  assert.deepEqual(skillProblems(trackedFiles(cwd), ["pharn-guard-fix", "pharn-guard-cover"], ["locked", "pharn-guard-fix"]), [
    "SKILL.md outside plugins/<plugin>/skills/<name>/: .agents/skills/x/SKILL.md",
    "product skill in skills-lock.json: pharn-guard-fix",
    "skill not in docs/agent-skills.md: extra",
    "documented skill not tracked: pharn-guard-cover",
  ]);
});
