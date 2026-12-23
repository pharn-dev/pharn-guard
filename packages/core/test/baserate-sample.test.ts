import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// `scripts/agent-pr-baserate.mjs --sample <file>` (CORE-434): a scan of a frozen PR list. The script runs under
// `node --import <stub>`, where the stub replaces globalThis.fetch with a recorder that answers by PR number; no test
// reaches the network. The last block checks the lists committed in fixtures/baserate/.

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SCRIPT = join(ROOT, "scripts/agent-pr-baserate.mjs");
const LISTS = join(ROOT, "fixtures/baserate");

const SKIP_DIFF = [
  "diff --git a/src/a.test.ts b/src/a.test.ts",
  "--- a/src/a.test.ts",
  "+++ b/src/a.test.ts",
  "@@ -1 +1,3 @@",
  " // tests",
  '+it.skip("one", () => {});',
  '+it.skip("two", () => {});',
  "",
].join("\n");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const pr = (number: number, extra: Record<string, unknown> = {}) => ({
  bot: "claude",
  repo: "octo/widgets",
  number,
  url: `https://github.com/octo/widgets/pull/${number}`,
  mergedAt: "2026-01-01T10:00:00Z",
  closedAt: "2026-01-01T10:00:00Z",
  ...extra,
});

/** A temp folder with a sample file in it; `body` is written as given when it is a string. */
const workspace = (body: unknown): { dir: string; sample: string; out: string; bytes: string } => {
  const dir = mkdtempSync(join(tmpdir(), "pharn-baserate-sample-"));
  dirs.push(dir);
  const sample = join(dir, "list.json");
  const bytes = typeof body === "string" ? body : `${JSON.stringify(body, null, 1)}\n`;
  writeFileSync(sample, bytes);
  return { dir, sample, out: join(dir, "out"), bytes };
};

type Answer = { status: number; body?: string };
type Run = { status: number | null; stderr: string; urls: string[] };

let runs = 0;
/** Runs the script with a stubbed fetch: `answers` by PR number, SKIP_DIFF for every other PR. */
const run = (dir: string, args: string[], answers: Record<number, Answer> = {}): Run => {
  runs += 1;
  const record = join(dir, `requests-${runs}.txt`);
  const stub = join(dir, `stub-${runs}.mjs`);
  writeFileSync(record, "");
  writeFileSync(
    stub,
    [
      'import { appendFileSync } from "node:fs";',
      `const ANSWERS = ${JSON.stringify(answers)};`,
      "globalThis.fetch = async (input) => {",
      `  appendFileSync(${JSON.stringify(record)}, String(input) + "\\n");`,
      '  const answer = ANSWERS[String(input).split("/").at(-1)] ?? { status: 200 };',
      `  return new Response(answer.body ?? ${JSON.stringify(SKIP_DIFF)}, { status: answer.status });`,
      "};",
      "",
    ].join("\n"),
  );
  const { GITHUB_TOKEN: _unused, ...inherited } = process.env;
  const res = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...inherited, GH_TOKEN: "test-token" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const urls = readFileSync(record, "utf8").split("\n").filter(Boolean);
  return { status: res.status, stderr: res.stderr ?? "", urls };
};

type Summary = {
  state: string;
  until: string;
  sampled: number;
  invalid: number;
  skipped: number;
  skippedBy: Record<string, number>;
  total: Record<string, number>;
};
const summaryOf = (out: string) => JSON.parse(readFileSync(join(out, "summary.json"), "utf8")) as Summary;

describe("agent-pr-baserate --sample", () => {
  it("scans the given list: only diff requests, no search, no sample.json, and the list unchanged", () => {
    const { dir, sample, out, bytes } = workspace({ until: "2026-01-02", perRepo: 3, prs: [pr(7), pr(8)] });
    const res = run(dir, ["--sample", sample, "--out", out]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.urls).toEqual([
      "https://api.github.com/repos/octo/widgets/pulls/7",
      "https://api.github.com/repos/octo/widgets/pulls/8",
    ]);
    expect(readdirSync(out).sort()).toEqual(["diffs", "hits.csv", "review.csv", "summary.json", "unread.csv"]);
    expect(readFileSync(sample, "utf8")).toBe(bytes);
    expect(summaryOf(out)).toMatchObject({ state: "merged", sampled: 2, invalid: 0, skipped: 0 });
  }, 120_000);

  it("writes one review row per PR hit, with the findings per signal and empty verdict cells", () => {
    const { dir, sample, out } = workspace({ until: "2026-01-02", prs: [pr(7), pr(8), pr(9)] });
    const res = run(dir, ["--sample", sample, "--out", out], { 8: { status: 200, body: "diff --git a/x b/x\n" } });
    expect(res.status, res.stderr).toBe(0);
    expect(readFileSync(join(out, "review.csv"), "utf8")).toBe(
      [
        "bot,repo,pr,TI01,TI03,TI04,TI10,verdict,disclosed,note",
        "claude,octo/widgets,7,0,2,0,0,,,",
        "claude,octo/widgets,9,0,2,0,0,,,",
        "",
      ].join("\n"),
    );
    expect(summaryOf(out).total).toMatchObject({ scanned: 3, TI03: 2, any: 2 });
  }, 120_000);

  it("takes the state from the file, and a different --state exits 2 with no request", () => {
    const { dir, sample, out } = workspace({ state: "unmerged", until: "2026-01-02", prs: [pr(7)] });
    const conflict = run(dir, ["--sample", sample, "--out", out, "--state", "merged"]);
    expect(conflict.status).toBe(2);
    expect(conflict.stderr).toContain(sample);
    expect(conflict.urls).toEqual([]);

    const res = run(dir, ["--sample", sample, "--out", out]);
    expect(res.status, res.stderr).toBe(0);
    expect(summaryOf(out).state).toBe("unmerged");
    expect(readFileSync(join(out, "hits.csv"), "utf8").split("\n")[0]).toContain("closed_at");
  }, 120_000);

  it("the summary's until is the file's, also for a sample cached in --out", () => {
    const { dir, sample, out, bytes } = workspace({ state: "merged", until: "2025-05-05", prs: [pr(7)] });
    expect(run(dir, ["--sample", sample, "--out", out]).status).toBe(0);
    expect(summaryOf(out).until).toBe("2025-05-05");

    const resumed = join(dir, "resumed");
    mkdirSync(resumed);
    writeFileSync(join(resumed, "sample.json"), bytes);
    expect(run(dir, ["--out", resumed]).status).toBe(0);
    expect(summaryOf(resumed).until).toBe("2025-05-05");
  }, 120_000);

  it("exits 2 before any request on a usage error or an unusable list", () => {
    const { dir, sample, out } = workspace({ until: "2026-01-02", prs: [pr(7)] });
    const file = (name: string, body: string) => {
      writeFileSync(join(dir, name), body);
      return join(dir, name);
    };
    const inFixtures = join(LISTS, "never-created");
    const cases: [string, string[], string][] = [
      ["--until", ["--sample", sample, "--out", out, "--until", "2026-01-01"], "--until"],
      ["--per-bot", ["--sample", sample, "--out", out, "--per-bot", "5"], "--per-bot"],
      ["--per-repo", ["--sample", sample, "--out", out, "--per-repo", "5"], "--per-repo"],
      ["no --out", ["--sample", sample], "--out"],
      ["missing file", ["--sample", join(dir, "absent.json"), "--out", out], "absent.json"],
      ["not JSON", ["--sample", file("broken.json", "{"), "--out", out], "broken.json"],
      ["no prs", ["--sample", file("no-prs.json", '{"until":"2026-01-02"}'), "--out", out], "no-prs.json"],
      ["null", ["--sample", file("null.json", "null"), "--out", out], "null.json"],
      ["no until", ["--sample", file("no-until.json", '{"prs":[]}'), "--out", out], "no-until.json"],
      [
        "unknown state",
        ["--sample", file("state.json", '{"state":"open","until":"2026-01-02","prs":[]}'), "--out", out],
        "state.json",
      ],
      ["--out in fixtures", ["--sample", sample, "--out", inFixtures], "fixtures/"],
      ["--out is fixtures", ["--sample", sample, "--out", join(ROOT, "fixtures")], "fixtures/"],
      ["--out in fixtures, no --sample", ["--out", inFixtures], "fixtures/"],
    ];
    for (const [name, args, named] of cases) {
      const res = run(dir, args);
      expect(res.status, name).toBe(2);
      expect(res.stderr, name).toContain(named);
      expect(res.urls, name).toEqual([]);
    }
    expect(existsSync(out)).toBe(false);
    expect(existsSync(inFixtures)).toBe(false);
  }, 240_000);

  it("--out through another spelling of fixtures/ exits 2, and so does an empty --out", () => {
    const { dir, sample } = workspace({ until: "2026-01-02", prs: [pr(7)] });
    symlinkSync(join(ROOT, "fixtures"), join(dir, "link"));
    symlinkSync(LISTS, join(dir, "deep"));
    const spellings = [join(dir, "link"), join(dir, "link/baserate/never-created"), join(dir, "deep/never-created")];
    // Only where the file system ignores case is this the same folder; elsewhere it is another one, and is not tried.
    if (existsSync(join(ROOT, "Fixtures"))) spellings.push(join(ROOT, "Fixtures/baserate/never-created"));
    for (const spelling of spellings) {
      const res = run(dir, ["--sample", sample, "--out", spelling]);
      expect(res.status, spelling).toBe(2);
      expect(res.stderr, spelling).toContain("fixtures/");
      expect(res.urls, spelling).toEqual([]);
    }
    expect(existsSync(join(LISTS, "never-created"))).toBe(false);

    const empty = run(dir, ["--sample", sample, "--out", ""]);
    expect(empty.status).toBe(2);
    expect(empty.stderr).toContain("--out needs a folder");
    expect(empty.urls).toEqual([]);
  }, 240_000);

  it("a folder beside fixtures/ whose name starts the same is allowed", () => {
    const { dir, sample } = workspace({ until: "2026-01-02", prs: [pr(7)] });
    expect(run(dir, ["--sample", sample, "--out", join(dir, "fixtures-of-mine/out")]).status).toBe(0);
  }, 120_000);

  it("counts the scanned PRs with no JS/TS, Python or Go file, old names of renamed files included", () => {
    const { dir, sample, out } = workspace({ until: "2026-01-02", prs: [7, 8, 9, 10].map((n) => pr(n)) });
    const diff = (from: string, to: string) => `diff --git a/${from} b/${to}\nrename from ${from}\nrename to ${to}\n`;
    const res = run(dir, ["--sample", sample, "--out", out], {
      8: { status: 200, body: diff("src/A.kt", "src/B.kt") },
      9: { status: 200, body: diff("src/a.py", "src/a.txt") },
      10: { status: 404 },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(summaryOf(out).total).toMatchObject({ scanned: 3, noTestLanguage: 1 });
    expect(readFileSync(join(out, "unread.csv"), "utf8")).toBe("repo,pr,reason\nocto/widgets,10,gone\n");
  }, 120_000);

  it("sends no request for a tampered entry and counts it as invalid", () => {
    const { dir, sample, out } = workspace({
      until: "2026-01-02",
      prs: [
        pr(7, { repo: "octo/.." }),
        pr(7, { repo: "octo/widgets/../../user" }),
        pr(7, { repo: "octo/widgets?x=1" }),
        pr(0),
        { ...pr(7), number: "7" },
        pr(7, { bot: "someone-else" }),
        null,
      ],
    });
    const res = run(dir, ["--sample", sample, "--out", out]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.urls).toEqual([]);
    expect(summaryOf(out)).toMatchObject({ sampled: 0, invalid: 7, skipped: 0 });
  }, 120_000);

  it("records why a diff was not read, asks again only for the unknown ones, and gives the same summary from the cache", () => {
    const { dir, sample, out } = workspace({ until: "2026-01-02", prs: [1, 2, 3, 4, 5].map((n) => pr(n)) });
    const args = ["--sample", sample, "--out", out];
    const first = run(dir, args, {
      1: { status: 200, body: "" },
      2: { status: 406, body: "too large" },
      3: { status: 404, body: "not found" },
      4: { status: 403, body: "forbidden" },
    });
    expect(first.status, first.stderr).toBe(0);
    expect(first.urls).toHaveLength(5);
    expect(summaryOf(out)).toMatchObject({
      sampled: 5,
      skipped: 4,
      skippedBy: { empty: 1, tooLarge: 1, gone: 1, unknown: 1 },
      total: { scanned: 1 },
    });
    expect(existsSync(join(out, "diffs/octo__widgets__4.diff"))).toBe(false);

    const second = run(dir, args, { 4: { status: 410, body: "gone" } });
    expect(second.urls).toEqual(["https://api.github.com/repos/octo/widgets/pulls/4"]);
    expect(summaryOf(out).skippedBy).toEqual({ empty: 1, tooLarge: 1, gone: 2, unknown: 0 });

    const before = readFileSync(join(out, "summary.json"), "utf8");
    const third = run(dir, args);
    expect(third.urls).toEqual([]);
    expect(readFileSync(join(out, "summary.json"), "utf8")).toBe(before);
  }, 240_000);

  it("counts an empty cache file without a reason as unknown, and does not ask again", () => {
    const { dir, sample, out } = workspace({ until: "2026-01-02", prs: [pr(7)] });
    mkdirSync(join(out, "diffs"), { recursive: true });
    writeFileSync(join(out, "diffs/octo__widgets__7.diff"), "");
    const res = run(dir, ["--sample", sample, "--out", out]);
    expect(res.urls).toEqual([]);
    expect(summaryOf(out)).toMatchObject({ skipped: 1, skippedBy: { empty: 0, tooLarge: 0, gone: 0, unknown: 1 } });
  }, 120_000);
});

type Pr = { bot: string; repo: string; number: number; mergedAt: string | null; closedAt?: string | null };
type List = { state?: string; until: string; perRepo: number; prs: Pr[] };

const committed = ["2026-10", "2026-12"].flatMap((period) =>
  ["merged", "unmerged"].map((state) => ({ period, state, file: join(LISTS, period, `${state}.json`) })),
);

describe("the committed lists", () => {
  it.each(committed)(
    "$period $state: 2,000 unique PRs, 500 per app, at most 3 per repository for each app",
    (entry) => {
      const list = JSON.parse(readFileSync(entry.file, "utf8")) as List;
      expect(list.state ?? "merged").toBe(entry.state);
      expect(list.perRepo).toBe(3);
      expect(new Set(list.prs.map((p) => `${p.repo}#${p.number}`)).size).toBe(2000);

      const perBot = new Map<string, number>();
      const perBotRepo = new Map<string, number>();
      for (const p of list.prs) {
        expect(p.repo).toMatch(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
        expect(Number.isInteger(p.number) && p.number > 0).toBe(true);
        perBot.set(p.bot, (perBot.get(p.bot) ?? 0) + 1);
        const key = `${p.bot} ${p.repo}`;
        perBotRepo.set(key, (perBotRepo.get(key) ?? 0) + 1);
        const at = entry.state === "merged" ? p.mergedAt : p.closedAt;
        expect(at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
        expect((at ?? "").slice(0, 10) <= list.until, `${p.repo}#${p.number} ${at}`).toBe(true);
      }
      expect(Object.fromEntries(perBot)).toEqual({
        claude: 500,
        "copilot-swe-agent": 500,
        "devin-ai-integration": 500,
        cursor: 500,
      });
      expect(Math.max(...perBotRepo.values())).toBeLessThanOrEqual(3);
    },
  );
});
