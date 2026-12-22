import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { EXIT_ERROR, EXIT_FAIL, EXIT_OK, main } from "../src/main.js";
import { fakeDeps } from "./fake-deps.js";

// The CLI's part of the 1.0 contract (CORE-482, docs/RELEASING.md): every command, flag and exit code recorded in
// fixtures/release/contract-names.txt is still there. The record is only read here; packages/core/test/contract.test.ts
// holds the rest of it.

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const recorded = () => read("fixtures/release/contract-names.txt").split("\n");
const recordedFlags = () =>
  recorded().flatMap((line) => {
    const [, command, flag, type] = /^cli (check|test) (--[a-z-]+) (string|boolean)$/.exec(line) ?? [];
    return command && flag && type ? [{ command, flag, type }] : [];
  });

/**
 * Whether the command takes the flag with that type. The options are parsed, strictly, before `--help` prints, so a flag
 * that is gone or now takes a value (or no longer does) exits 2 with nothing read or run.
 */
async function accepts(command: string, flag: string, type: string): Promise<boolean> {
  const args = type === "string" ? [`${flag}=x`] : [flag];
  if (flag !== "--version") args.push("--help");
  const fake = fakeDeps({});
  const code = await main([command, ...args], fake);
  expect(fake.gitCalls, "nothing runs").toEqual([]);
  return code === EXIT_OK;
}

/** The flags a command's help names in its option list. */
async function helpFlags(command: string): Promise<string[]> {
  const fake = fakeDeps({});
  await main([command, "--help"], fake);
  return [...fake.out.matchAll(/^ {2}(?:-[a-z], )?(--[a-z-]+)/gm)].map((m) => m[1] as string);
}

describe("the CLI's frozen surface", () => {
  it("takes every recorded flag of check and test, with the recorded type", async () => {
    const flags = recordedFlags();
    expect(flags.length).toBeGreaterThanOrEqual(31);
    const refused: string[] = [];
    for (const { command, flag, type } of flags) {
      if (!(await accepts(command, flag, type))) refused.push(`${command} ${flag} ${type}`);
    }
    expect(refused, "recorded flags that are gone or changed").toEqual([]);
  });

  it("tests of the test: a flag that is not there, or has the other type, is refused", async () => {
    expect(await accepts("check", "--no-such-flag", "boolean")).toBe(false);
    expect(await accepts("check", "--agent-pr", "string")).toBe(false);
    expect(await accepts("test", "--swap-check", "string")).toBe(false);
  });

  it("keeps the exit codes of check", () => {
    expect(recorded().filter((line) => line.startsWith("exit "))).toEqual([
      `exit check ${EXIT_OK} pass-or-warn`,
      `exit check ${EXIT_FAIL} fail`,
      `exit check ${EXIT_ERROR} error`,
    ]);
  });

  it("records every flag of the help when a release is prepared", async () => {
    // Between releases a new flag may wait for its line; the release PR, with nothing under Unreleased, adds it.
    const releasing = !/^- /m.test(read("CHANGELOG.md").split(/^## \[/m)[1] ?? "");
    const unrecorded: string[] = [];
    for (const command of ["check", "test"]) {
      const known = new Set(recordedFlags().flatMap((entry) => (entry.command === command ? [entry.flag] : [])));
      const flags = await helpFlags(command);
      expect(flags, `${command} --help lists its flags`).toContain("--junit");
      unrecorded.push(...flags.filter((flag) => !known.has(flag)).map((flag) => `cli ${command} ${flag}`));
    }
    expect(releasing ? unrecorded : [], "add these to fixtures/release/contract-names.txt").toEqual([]);
  });
});
