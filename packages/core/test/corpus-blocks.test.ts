import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// `scripts/corpus-blocks.mjs` (CORE-434): of the pull requests a precision corpus blocks, how many are blocked wrongly.
// The files are written here; the committed ones are held by agent-pr-data-docs.test.ts.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HEADER = "repo,pr,signal,severity,path,line,code,detail,verdict,note";
const row = (pr: number, signal: string, severity: string, verdict: string) =>
  `octo/widgets,${pr},${signal},${severity},,,,,${verdict},`;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = (ts: string[], py: string[] | null, args: string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), "pharn-corpus-blocks-"));
  dirs.push(dir);
  writeFileSync(join(dir, "review-ts.csv"), `${[HEADER, ...ts].join("\n")}\n`);
  if (py !== null) writeFileSync(join(dir, "review-py.csv"), `${[HEADER, ...py].join("\n")}\n`);
  return spawnSync(process.execPath, ["scripts/corpus-blocks.mjs", dir, ...args], { cwd: ROOT, encoding: "utf8" });
};

// PR 1: a right and a wrong block. PR 2: two wrong blocks. PR 3: a right one. PR 4: a wrong warning. PR 5: nothing.
const TS = [
  row(1, "TI01", "block", "FP"),
  row(1, "TI02", "block", "TP"),
  row(2, "TI01", "block", "FP"),
  row(2, "TEXT_TRUNCATED", "block", "FP"),
  row(3, "TI02", "block", "TP"),
  row(4, "TI12", "warn", "FP"),
  row(5, "none", "", ""),
];
const PY = [row(6, "TI02", "block", "unclear"), row(6, "TI02", "block", "FP"), row(7, "none", "", "")];

describe("corpus-blocks", () => {
  it("counts a PR once however many blocks it has, and an unclear block as not wrong", () => {
    const res = run(TS, PY, ["--format", "json"]);
    expect(res.status, res.stderr).toBe(0);
    const counts = JSON.parse(res.stdout);
    expect(counts.TypeScript).toMatchObject({ prs: 5, blocked: 3, withWrongBlock: 2, onlyWrongBlocks: 1 });
    expect(counts.Python).toMatchObject({ prs: 2, blocked: 1, withWrongBlock: 1, onlyWrongBlocks: 0 });
    expect(counts.TypeScript.signals).toEqual([
      { signal: "TI01", blocked: 2, wrong: 2 },
      { signal: "TI02", blocked: 2, wrong: 0 },
      { signal: "TEXT_TRUNCATED", blocked: 1, wrong: 1 },
    ]);
  });

  it("prints the PRs blocked, then a row per signal, the errors after the signals, and all of them together", () => {
    const lines = run(TS, PY).stdout.split("\n");
    expect(lines).toContain("| TypeScript | 5 | 3 | 2 (67%) | 1 (33%) |");
    expect(lines).toContain("| Python | 2 | 1 | 1 (100%) | 0 (0%) |");
    expect(lines).toContain("| Both | 7 | 4 | 3 (75%) | 1 (25%) |");
    expect(lines.slice(-5)).toEqual([
      "| TI01 | 2 | 2 | 40.0% | 0 | 0 | 0.0% |",
      "| TI02 | 2 | 0 | 0.0% | 1 | 1 | 50.0% |",
      "| `TEST_INTEGRITY_TEXT_TRUNCATED` | 1 | 1 | 20.0% | 0 | 0 | 0.0% |",
      "| **Any of them** | **3** | **2** | **40.0%** | **1** | **1** | **50.0%** |",
      "",
    ]);
  });

  it("a block without a verdict exits 1", () => {
    const res = run([row(1, "TI01", "block", "")], PY);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("1 block row(s) have no verdict");
  });

  it("a missing file, a bad header, an unknown verdict and a usage error exit 2", () => {
    expect(run(TS, null).stderr).toContain("review-py.csv");
    expect(run(TS, null).status).toBe(2);
    expect(run(['"broken'], PY).status).toBe(2);
    expect(run([row(1, "TI01", "block", "maybe")], PY).status).toBe(2);
    expect(run(TS, PY, ["--format", "csv"]).status).toBe(2);
    expect(run(TS, PY, ["extra"]).status).toBe(2);
    expect(run(TS, PY, ["--what"]).status).toBe(2);
  });
});
