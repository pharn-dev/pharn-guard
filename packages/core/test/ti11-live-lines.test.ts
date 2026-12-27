import { describe, expect, it } from "vitest";
import { liveLines } from "../src/signals/ti11LiveLines.js";
import { measureGrowth } from "./growth.js";

// CORE-1607: which lines of a `run:` script a shell reaches. `+` runs, `=` is text in a heredoc or a string, `-` never runs.

const marks = (script: string): string =>
  liveLines(script.split("\n"))
    .map((line) => (line === null ? "-" : line.held ? "=" : "+"))
    .join("");

describe("liveLines", () => {
  it.each([
    ["a heredoc", "cat <<EOF\npytest\nEOF\npytest", "+==+"],
    ["a quoted end marker", "cat <<'EOF'\npytest\nEOF\npytest", "+==+"],
    ["a heredoc with stripped tabs", "cat <<-EOF\n\tpytest\n\tEOF\npytest", "+==+"],
    ["an indented end marker that ends nothing", "cat <<EOF\npytest\n EOF\npytest", "+==="],
    ["two heredocs on one line", "cat <<A <<B\na\nA\nb\nB\npytest", "+====+"],
    ["a here-string", 'cat <<< "a"\npytest', "++"],
    ["a shift in an arithmetic expression", "echo $((1 << 2))\npytest", "++"],
    ["a string over two lines", 'echo "\npytest\n"\npytest', "+==+"],
    ["a heredoc in a substitution in a string", 'x="$(cat <<EOF\npytest\nEOF\n)"\npytest', "+===+"],
    ["a quote that never closes", "echo it's\npytest", "++"],
    ["an apostrophe in a comment", "# it's\npytest", "++"],
    ["an escaped quote", "echo it\\'s\npytest", "++"],
  ])("%s", (_name, script, expected) => {
    expect(marks(script)).toBe(expected);
  });

  it.each([
    ["exit", "a\nexit\npytest", "++-"],
    ["exit 0", "a\nexit 0\npytest", "++-"],
    ["exit after a semicolon", "a; exit 0\npytest", "+-"],
    ["exit in front of ||", "exit 0 || a\npytest", "+-"],
    ["exit with a comment", "exit 0 # done\npytest", "+-"],
    ["exit after a closed if", "if a; then b; fi\nexit 0\npytest", "++-"],
    ["exit after a function", "f() {\n  exit 1\n}\nexit 0\npytest", "++++-"],
    ["exit after a case", "case x in\n  a) b;;\nesac\nexit 0\npytest", "++++-"],
    ["exec of a program", "exec true\npytest", "+-"],
  ])("ends the script at %s", (_name, script, expected) => {
    expect(marks(script)).toBe(expected);
  });

  it.each([
    ["in an if", "if a; then\n  exit 0\nfi\npytest", "++++"],
    ["in a one-line if", "if a; then exit 0; fi\npytest", "++"],
    ["after &&", "a && exit 0\npytest", "++"],
    ["after ||", "a || exit 1\npytest", "++"],
    ["after || on the line before", "a ||\nexit 1\npytest", "+++"],
    ["in a group after ||", "a || { echo b; exit 1; }\npytest", "++"],
    ["in a group over lines", "a || {\n  exit 1\n}\npytest", "++++"],
    ["in a subshell", "(exit 0)\npytest", "++"],
    ["in a substitution", "x=$(exit 0)\npytest", "++"],
    ["in a loop", "for a in b; do\n  exit 0\ndone\npytest", "++++"],
    ["in a case", "case $x in\n  a)\n    exit 0\n    ;;\nesac\npytest", "++++++"],
    ["in a function", "f() {\n  exit 1\n}\npytest", "++++"],
    ["in a pipe", "exit 0 | cat\npytest", "++"],
    ["in the background", "exit 0 &\npytest", "++"],
    ["as an argument", "echo exit 0\npytest", "++"],
    ["on a continued line", "echo \\\nexit 0\npytest", "+++"],
    ["after an array", "a=(b c) exit\npytest", "++"],
    ["as exec of a descriptor", "exec 3>&1\npytest", "++"],
    ["with a redirect to a descriptor", "a 2>&1\npytest", "++"],
  ])("does not end the script at an exit %s", (_name, script, expected) => {
    expect(marks(script)).toBe(expected);
  });

  it("keeps what a line runs before its exit", () => {
    expect(liveLines(["pytest; exit 0; tox"])).toEqual([{ text: "pytest;", held: false }]);
    expect(liveLines(["exit 0; pytest"])).toEqual([{ text: "", held: false }]);
    expect(liveLines(["    a; exit 0", "    b"])).toEqual([{ text: "    a;", held: false }, null]);
  });

  it.each(["(", "<<", "' ", "a ", "$((", "\\", "<<a ", "if ", "; "])(
    "grows linearly with %j",
    async (unit) => {
      const wide = (size: number) => () => void liveLines([unit.repeat(size)]);
      const tall = (size: number) => () => void liveLines(Array.from({ length: size }, () => unit));
      for (const run of [wide, tall]) {
        const growth = await measureGrowth(run(20_000), run(80_000));
        expect(growth.ratio, growth.detail).toBeLessThan(8);
      }
    },
    600_000,
  );
});
