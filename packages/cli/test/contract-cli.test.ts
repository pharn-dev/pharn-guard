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

/** Whether the command reads every value of the flag: it refuses a bad one also when a good one follows. */
async function repeats(command: string, flag: string): Promise<boolean> {
  const rest = command === "test" ? ["--junit=a", "--swap-check", "--swap-base=a", "--swap-report=a", "--", "a"] : [];
  const refuses = async (...values: string[]) => {
    const fake = fakeDeps({});
    await main([command, ...values.map((value) => `${flag}=${value}`), ...rest], fake);
    return fake.err.startsWith(`pharn-guard: ${flag}`);
  };
  return (await refuses("a{b}", "cursor")) && !(await refuses("cursor"));
}

/** The exit code and the output of a call that only prints. */
async function printed(...args: string[]) {
  const fake = fakeDeps({});
  return { code: await main(args, fake), out: fake.out };
}

/** The record's lines for the flags a command's help lists. */
async function helpLines(command: string): Promise<string[]> {
  const { out } = await printed(command, "--help");
  return [...out.matchAll(/^ {2}(?:(-[a-z]), )?(--[a-z-]+)( <)?(.*)$/gm)].flatMap(([, short, flag, value, text]) => [
    `cli ${command} ${flag} ${value ? "string" : "boolean"}`,
    ...(short ? [`cli ${command} ${short} ${flag}`] : []),
    ...(text?.includes("(repeatable") ? [`cli ${command} ${flag} repeatable`] : []),
  ]);
}

describe("the CLI's frozen surface", () => {
  it("takes every recorded flag of check and test, with the recorded type", async () => {
    const flags = recordedFlags();
    // 31 before CORE-1927 took `--quarantine-file` out of both commands.
    expect(flags.length).toBeGreaterThanOrEqual(29);
    const refused: string[] = [];
    for (const { command, flag, type } of flags) {
      if (!(await accepts(command, flag, type))) refused.push(`${command} ${flag} ${type}`);
    }
    expect(refused, "recorded flags that are gone or changed").toEqual([]);
    const known = /^cli (?:check|test) (?:--[a-z-]+ (?:string|boolean|repeatable)|-[a-z] --[a-z-]+)$/;
    expect(recorded().filter((line) => line.startsWith("cli ") && !known.test(line))).toEqual([]);
  });

  it("reads every value of a recorded repeatable flag", async () => {
    const lines = recorded().filter((line) => /^cli .* repeatable$/.test(line));
    expect(lines.length).toBeGreaterThanOrEqual(7);
    for (const line of lines) {
      const [, command = "", flag = ""] = line.split(" ");
      expect(await repeats(command, flag), line).toBe(true);
    }
    expect(await repeats("check", "--base"), "control: of two --base the last one counts").toBe(false);
  });

  it("takes every recorded short flag as its long one, and those of check with no command too", async () => {
    const lines = recorded().filter((line) => /^cli \w+ -[a-z] /.test(line));
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      const [, command = "", short = "", long = ""] = line.split(" ");
      const expected = await printed(command, long);
      expect(expected.code, line).toBe(EXIT_OK);
      expect(await printed(command, short), line).toEqual(expected);
      if (command === "check") expect([await printed(short), await printed(long)], line).toEqual([expected, expected]);
    }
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
    const lines = [...(await helpLines("check")), ...(await helpLines("test"))];
    expect(lines).toEqual(expect.arrayContaining(["cli check --junit string", "cli test --junit string"]));
    const unrecorded = lines.filter((line) => !recorded().includes(line));
    expect(releasing ? unrecorded : [], "add these to fixtures/release/contract-names.txt").toEqual([]);
  });
});
