import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { nodeDeps } from "../src/nodeDeps.js";

// CORE-1607: `pharn-guard check` reads .pharn/ci.yml from the working tree when the change does not touch it, so an agent
// can write one and leave it uncommitted. The CLI then says so on stderr. Each case runs main() over a real repository.

const CONFIG = ".pharn/ci.yml";
const STRICT = "coverage:\n  threshold: 90\n";
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A repository whose feature commit adds one source line, then `after` edits the working tree. */
async function notes(base: Record<string, string>, after: (dir: string) => void, args: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-uncommitted-")));
  dirs.push(dir);
  const sh = (...rest: string[]) => execFileSync("git", rest, { cwd: dir, encoding: "utf8" });
  const put = (path: string, text: string) => {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  sh("init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.email", "test@example.com"],
    ["user.name", "test"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
  ] as const) {
    sh("config", key, value);
  }
  for (const [path, text] of Object.entries({ ".gitignore": "coverage/\n", ...base })) put(path, text);
  sh("add", "-A");
  sh("commit", "-q", "-m", "base");
  sh("checkout", "-q", "-b", "feature");
  put("src/app.ts", "export const a = 1;\n");
  sh("add", "-A");
  sh("commit", "-q", "-m", "change");
  put("coverage/lcov.info", "SF:src/app.ts\nDA:1,1\nend_of_record\n");
  after(dir);
  const deps = nodeDeps(dir);
  let err = "";
  deps.stdout = () => {};
  deps.stderr = (text) => {
    err += text;
  };
  const code = await main(["check", "--base", "main", ...args], deps);
  return { code, config: err.split("\n").filter((line) => line.startsWith("config: ")) };
}

const write =
  (text: string, path = CONFIG) =>
  (dir: string) => {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
const line = (how: string, name = CONFIG) => `config: ${name} ${how}, so this run uses settings that no commit shows`;

describe("pharn-guard check: a config that is not the committed one", () => {
  it("says that an uncommitted config is used, and keeps the exit code", async () => {
    expect(await notes({}, write("coverage:\n  threshold: 1\n"))).toEqual({
      code: 0,
      config: [line("is not committed at HEAD")],
    });
  });

  it("says that an edited config is used", async () => {
    const run = await notes({ [CONFIG]: STRICT }, write("coverage:\n  threshold: 1\n"));
    expect(run.config).toEqual([line("in the working tree differs from the copy at HEAD")]);
  });

  it("says that a config is deleted from the working tree", async () => {
    const run = await notes({ [CONFIG]: STRICT }, (dir) => rmSync(join(dir, CONFIG)));
    expect(run.config).toEqual([line("is at HEAD but not in the working tree")]);
  });

  it("says it of an ignored config, and of the one --config names", async () => {
    const ignored = await notes({ ".gitignore": "coverage/\n.pharn/\n" }, write(STRICT));
    expect(ignored.config).toEqual([line("is not committed at HEAD")]);
    const named = await notes({}, write(STRICT, "other.yml"), ["--config", "other.yml"]);
    expect(named.config).toHaveLength(1);
    expect(named.config[0]).toContain("is not committed at HEAD");
  });

  it("says nothing with the committed config, one with CRLF line ends, or none", async () => {
    expect((await notes({ [CONFIG]: STRICT }, () => {})).config).toEqual([]);
    expect((await notes({ [CONFIG]: STRICT }, write(STRICT.replaceAll("\n", "\r\n")))).config).toEqual([]);
    expect((await notes({}, () => {})).config).toEqual([]);
  });
});
