// Pharn Guard's prompt-injection scan reads the files a change adds to a skill. plugins/pharn-guard/skills/ is not an
// agent directory to it, so there it leaves out test file names and fixture directories (DEFAULT_EXEMPT_NAMES and
// DEFAULT_EXEMPT_DIRS in packages/core/src/injection/paths.ts), and does not report a file it cannot read as text or a
// link. The skills are installed from these files, so none of them may be skipped for its name, its type or its encoding.
// Their text, moved-in files included, is read by packages/core/test/plugin-skills-scan.test.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..", "..", "..");
const SKILLS = "plugins/pharn-guard/skills";

// Tracked files and new ones git does not ignore, so a file fails here before it is added.
function skillFiles(cwd) {
  const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", SKILLS];
  return [...new Set(execFileSync("git", args, { cwd, encoding: "utf8" }).split("\0").filter(Boolean))].sort();
}

function isUtf8(bytes) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Why the scan would skip the file at `path`, or null. */
function problemOf(cwd, path) {
  if (/\.(?:test|spec)\./.test(basename(path))) return "test file name";
  if (/\/(?:__fixtures__|testdata)\//.test(path)) return "fixture directory";
  const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false });
  if (stat === undefined) return null; // deleted here, still in the index
  if (stat.isSymbolicLink()) return "symlink";
  if (!stat.isFile()) return "not a regular file";
  const bytes = readFileSync(join(cwd, path));
  if (bytes.includes(0)) return "NUL byte";
  return isUtf8(bytes) ? null : "not UTF-8";
}

function skippedFiles(cwd) {
  return skillFiles(cwd).flatMap((path) => {
    const problem = problemOf(cwd, path);
    return problem === null ? [] : [`${path.slice(SKILLS.length + 1)}: ${problem}`];
  });
}

test("no file of the skills has a name, a type or an encoding the prompt-injection scan skips", () => {
  assert.ok(skillFiles(root).length >= 5, "no skill files listed");
  assert.deepEqual(skippedFiles(root), []);
});

const CASES = [
  ["a *.test.* file", "x/references/notes.test.md", "text\n", "test file name"],
  ["a *.spec.* file", "x/scripts/a.spec.mjs", "text\n", "test file name"],
  ["a file in __fixtures__/", "x/__fixtures__/a.md", "text\n", "fixture directory"],
  ["a file in testdata/", "x/references/testdata/a.md", "text\n", "fixture directory"],
  ["a file that is not UTF-8", "x/references/latin1.md", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "not UTF-8"],
  ["a file with a NUL byte", "x/scripts/data", "a\0b\n", "NUL byte"],
  ["a symlink", "x/references/link.md", null, "symlink"],
];

for (const [title, path, content, problem] of CASES) {
  for (const tracked of [true, false]) {
    test(`${title} fails the check (${tracked ? "tracked" : "not added yet"})`, (t) => {
      const cwd = mkdtempSync(join(tmpdir(), "scannable-files-"));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const git = (...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
      git("init", "--quiet");
      const target = join(cwd, SKILLS, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(join(cwd, SKILLS, "x/SKILL.md"), "---\nname: x\n---\nzażółć\n");
      if (content === null) symlinkSync("../SKILL.md", target);
      else writeFileSync(target, content);
      if (tracked) git("add", ".");
      assert.deepEqual(skippedFiles(cwd), [`${path}: ${problem}`]);
    });
  }
}
