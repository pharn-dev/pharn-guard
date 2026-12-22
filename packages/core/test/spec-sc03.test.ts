import { describe, expect, it } from "vitest";
import { checkContractScope, checkPathScope } from "../src/spec/scope.js";
import { sc02 } from "./sc02.js";
import { codesOf, diffOf, edits, outside, sc03, scoped, textOf } from "./sc03.js";
import { validateReport } from "./schema.js";

// CORE-476 (SC03): the changed paths against the contract's allowed and protected paths. The level under an org policy is
// spec-sc03-policy.test.ts, the comment spec-sc03-render.test.ts.

describe("one changed path at a time", () => {
  it("inside the scope: no finding and no message", () => {
    const report = sc03("inside");
    expect(report.spec?.scope).toEqual({ checked: true, paths: 2, outside: 0, protected: 0 });
    expect(report.spec?.signals).toEqual([]);
    expect(codesOf(report)).toEqual([]);
  });

  it.each([
    ["outside", ["src/billing/pay.ts outside-allowed"], "1 of 2 changed paths are", "1 not in its allowed paths"],
    ["protected", ["src/auth/keys.ts protected"], "1 of 2 changed paths are", "1 protected"],
    ["rename-out", ["src/billing/token.ts outside-allowed"], "1 of 2 changed paths are", "1 not in its allowed paths"],
    ["rename-in", ["src/billing/token.ts outside-allowed"], "1 of 2 changed paths are", "1 not in its allowed paths"],
    ["delete", ["src/billing/old.ts outside-allowed"], "1 of 1 changed path is", "1 not in its allowed paths"],
    [
      "mode-and-submodule",
      ["scripts/run.sh outside-allowed", "vendor/lib outside-allowed"],
      "2 of 2 changed paths are",
      "2 not in its allowed paths",
    ],
  ])("%s is a finding", (diff, found, count, listed) => {
    const report = sc03(diff);
    expect(outside(report)).toEqual(found);
    expect(codesOf(report)).toEqual([["warn", "TASK_CONTRACT_SC03"]]);
    expect(textOf(report, "TASK_CONTRACT_SC03")).toBe(
      `${count} outside the scope of the task contract from the pull request description: ${listed}.`,
    );
    expect(report.spec?.signals[0]).toMatchObject({
      severity: "warn",
      fix: { kind: "split-pr", target: found[0]?.split(" ")[0] },
    });
  });

  it("names the source of the lists in the message", () => {
    expect(textOf(sc03("outside", { source: "app" }), "TASK_CONTRACT_SC03")).toContain("task contract from pharn.dev:");
    expect(textOf(sc03("outside", { source: "file" }), "TASK_CONTRACT_SC03")).toContain(
      "task contract from the file the caller named:",
    );
  });

  it("both rules are counted apart, and a path is one finding however often the diff names it", () => {
    const files = [...edits("src/auth/keys.ts", "b.ts", "a.ts", "src/auth/ok.ts")];
    files.push({ ...files[1], oldPath: "src/auth/ok.ts" } as (typeof files)[number]);
    const report = sc03(files);
    expect(outside(report)).toEqual(["src/auth/keys.ts protected", "b.ts outside-allowed", "a.ts outside-allowed"]);
    expect(report.spec?.scope).toEqual({ checked: true, paths: 4, outside: 2, protected: 1 });
    expect(textOf(report, "TASK_CONTRACT_SC03")).toContain("3 of 4 changed paths");
    expect(textOf(report, "TASK_CONTRACT_SC03")).toContain(": 2 not in its allowed paths, 1 protected.");
  });
});

describe("the lists", () => {
  it("neither list: nothing is checked and one note says so, at any level", () => {
    const report = sc03("outside", { lists: {} });
    expect(report.spec?.scope).toEqual({ checked: false, reason: "no-scope" });
    expect(codesOf(report)).toEqual([["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    expect(report.verdict).toBe("pass");
  });

  it("protected paths alone allow every other path; a protected path outside the allowed ones is protected", () => {
    expect(outside(sc03("outside", { lists: { protectedPaths: ["src/auth/**"] } }))).toEqual([
      "src/auth/login.ts protected",
    ]);
    const lists = { allowedPaths: ["docs/**"], protectedPaths: ["src/billing/**"] };
    expect(outside(sc03("outside", { lists }))).toEqual([
      "src/auth/login.ts outside-allowed",
      "src/billing/pay.ts protected",
    ]);
  });

  it("the globs are the existing matcher's: *, ** and ?, anchored, case-sensitive", () => {
    const inside = (glob: string, path: string) => outside(sc03(edits(path), { lists: { allowedPaths: [glob] } }));
    for (const [glob, path] of [
      ["src/*.ts", "src/a.ts"],
      ["src/**", "src/a/b.ts"],
      ["**/a.ts", "a.ts"],
      ["app/?id?/page.tsx", "app/[id]/page.tsx"],
    ] as const) {
      expect(inside(glob, path)).toEqual([]);
    }
    for (const [glob, path] of [
      ["src/*.ts", "src/a/b.ts"],
      ["src/a.ts", "x/src/a.ts"],
      ["src/**", "SRC/a.ts"],
      ["src/?.ts", "src/ab.ts"],
    ] as const) {
      expect(inside(glob, path)).toEqual([`${path} outside-allowed`]);
    }
  });

  it("the walk knows nothing of globs: a caller's literal path keeps its brackets", () => {
    const allows = (path: string) => path === "app/[id]/page.tsx";
    expect(checkPathScope(edits("app/[id]/page.tsx", "app/i/page.tsx"), { allows })).toEqual({
      paths: 2,
      findings: [{ path: "app/i/page.tsx", rule: "outside-allowed" }],
      generated: 0,
    });
  });
});

describe("lockfiles and generated files", () => {
  it("outside the allowed paths are no finding and are counted; a file renamed to a generated name is judged by its old path", () => {
    const report = sc03("generated");
    expect(outside(report)).toEqual(["src/billing/pay.ts outside-allowed"]);
    expect(report.spec?.scope).toEqual({ checked: true, paths: 6, outside: 1, protected: 0, generated: 4 });
  });

  it("a protected one is a finding, whatever its name; one inside the scope is not counted", () => {
    const lists = { allowedPaths: ["**"], protectedPaths: ["pnpm-lock.yaml"] };
    const report = sc03(edits("pnpm-lock.yaml", "yarn.lock"), { lists });
    expect(outside(report)).toEqual(["pnpm-lock.yaml protected"]);
    expect(report.spec?.scope).toEqual({ checked: true, paths: 2, outside: 0, protected: 1 });
    expect(codesOf(report)).toEqual([["warn", "TASK_CONTRACT_SC03"]]);
  });

  const WORKFLOW = ".github/workflows/deploy.generated.yml protected";
  it.each([
    [[".github/**", "pnpm-lock.yaml"], [WORKFLOW, "pnpm-lock.yaml protected"], { protected: 2 }],
    [[".github/**"], [WORKFLOW], { protected: 1, generated: 1 }],
    [["src/auth/keys.ts"], [], { protected: 0, generated: 2 }],
  ])("generated names outside the allowed paths, %j protected", (protectedPaths, found, counts) => {
    const report = sc03("generated-protected", { lists: { allowedPaths: ["src/auth/**"], protectedPaths } });
    expect(outside(report)).toEqual(found);
    expect(report.spec?.scope).toEqual({ checked: true, paths: 3, outside: 0, ...counts });
    expect(codesOf(report)).toEqual(found.length === 0 ? [] : [["warn", "TASK_CONTRACT_SC03"]]);
  });

  it("coverage.exclude hides nothing: a pull request can widen it", () => {
    expect(outside(sc03("outside", { extra: { exclude: ["src/**"] } }))).toEqual([
      "src/billing/pay.ts outside-allowed",
    ]);
  });

  it("a vendored or minified file is a path like any other", () => {
    expect(outside(sc03(edits("vendor/x.js", "dist/a.min.js")))).toHaveLength(2);
  });
});

describe("without a diff", () => {
  it("is a note", () => {
    const report = sc03(null);
    expect(report.spec?.scope).toEqual({ checked: false, reason: "no-diff" });
    expect(codesOf(report)).toEqual([["info", "TASK_CONTRACT_SCOPE_NOT_CHECKED"]]);
    expect(checkContractScope(scoped({}), null)).toEqual({ checked: false, reason: "no-scope" });
  });
});

describe("the cap of spec.signals", () => {
  const many = (n: number) => edits(...Array.from({ length: n }, (_, i) => `x/${i}.ts`));
  const run = (tests: number, paths: number) => {
    // A criterion holds at most 50 tests.
    const criteria: Record<string, string[]> = {};
    for (let i = 0; i < tests; i++) {
      const id = `AC${Math.floor(i / 50)}`;
      criteria[id] = [...(criteria[id] ?? []), `t${i}`];
    }
    const report = sc02(criteria, [{ path: "j.xml", text: "<testsuite><testcase name='x'/></testsuite>" }], {
      extra: { diff: { parsed: many(paths) } },
    });
    const ids = (report.spec?.signals ?? []).map((s) => s.id);
    const n2 = ids.filter((id) => id === "SC02").length;
    // SC02's come first.
    expect(ids.lastIndexOf("SC02")).toBe(n2 - 1);
    return [n2, ids.length - n2, report.spec?.signalsOmitted];
  };

  it.each([
    [150, 150, 100, 100, 100],
    [250, 1, 199, 1, 51],
    [20, 300, 20, 180, 120],
    [250, 0, 200, 0, 50],
    [100, 100, 100, 100, undefined],
  ])("%i tests and %i paths", (tests, paths, listedTests, listedPaths, omitted) => {
    expect(run(tests, paths)).toEqual([listedTests, listedPaths, omitted]);
  });
});

describe("the schema", () => {
  it("lets neither signal carry the other's fields", () => {
    const report = sc03("outside");
    const [signal] = report.spec?.signals ?? [];
    const valid = (extra: object) =>
      validateReport({ ...report, spec: { ...report.spec, signals: [{ ...signal, ...extra }] } });
    expect(valid({})).toBe(true);
    for (const extra of [{ test: "t" }, { criterion: "c" }, { result: "failed" }, { rule: "x" }, { id: "SC02" }]) {
      expect(valid(extra)).toBe(false);
    }
    expect(valid({ path: undefined })).toBe(false);
  });
});

describe("size", () => {
  it("5,000 paths against 200 globs is one pass", { timeout: 60_000 }, () => {
    const allowedPaths = Array.from({ length: 200 }, (_, i) => `packages/p${i}/**/src/*.ts`);
    const paths = (n: number) => edits(...Array.from({ length: n }, (_, i) => `apps/a${i}/b/src/file.ts`));
    const time = (n: number) => {
      const diff = paths(n);
      const start = performance.now();
      expect(checkContractScope(scoped({ allowedPaths }), diff)).toMatchObject({ checked: true, paths: n });
      return performance.now() - start;
    };
    time(500);
    const [small, large] = [time(1_000), time(5_000)];
    // Five times the paths; a quadratic walk would take 25 times as long.
    expect(large).toBeLessThan(small * 15 + 200);
  });
});

it("the scope fixtures hold what their names say", () => {
  expect(diffOf("rename-out")).toMatchObject([{ status: "renamed", oldPath: "src/auth/token.ts" }]);
  expect(diffOf("delete")).toMatchObject([{ status: "deleted" }]);
  expect(diffOf("mode-and-submodule").map((f) => f.path)).toEqual(["scripts/run.sh", "vendor/lib"]);
  expect(diffOf("generated-protected")).toMatchObject([
    { path: "src/auth/login.ts" },
    { path: ".github/workflows/deploy.generated.yml", status: "added" },
    { path: "pnpm-lock.yaml" },
  ]);
});
