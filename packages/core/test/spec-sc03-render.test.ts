import { describe, expect, it } from "vitest";
import { parseJunitSources } from "../src/junit/results.js";
import { renderMarkdown } from "../src/render/markdown.js";
import type { Report } from "../src/report.js";
import type { ContractApproval } from "../src/spec/types.js";
import { contractOf, input } from "./sc02.js";
import { edits, LISTS, sc03, specPolicy } from "./sc03.js";
import { expectValidReport } from "./schema.js";
import { check } from "./text-coverage.js";

// CORE-476 (SC03): what the comment says about the changed paths and the approval. A path is the pull request author's
// text and a login is a reviewer's, so each stands in one code span; a glob of the contract is never shown.

const HINT =
  "Hint: Move the named paths into a pull request of their own, or revert them. Lockfiles, snapshots and `*.generated.*` files count only when protected, or in a fix held to its fix task.";
const STANDS: ContractApproval = { state: "stands", by: "Reviewer-1" };

function rendered(report: Report, maxRows?: number) {
  const markdown = renderMarkdown(report, maxRows === undefined ? {} : { maxRows });
  const section = /### 📋 Spec\n\n[^\n]*\n\n([\s\S]*?)\n\n###/.exec(markdown)?.[1] ?? "";
  const messages = /### 💬 Messages[\s\S]*?\n\n###/.exec(markdown)?.[0] ?? "";
  return { markdown, section, messages };
}
/** The section without the lines SC02 writes for a contract that names no test. */
const paths = (report: Report, maxRows?: number) =>
  rendered(report, maxRows).section.replace(/Tests not checked: [^\n]*\n\nHint: [^\n]*\n\n/, "");

describe("the Spec section", () => {
  it("all inside", () => {
    expect(paths(sc03("inside"))).toBe("✅ All 2 changed paths are inside its scope.");
    expect(paths(sc03(edits("src/auth/a.ts")))).toBe("✅ The changed path is inside its scope.");
    expect(paths(sc03([]))).toBe("✅ No path was changed, so none is outside its scope.");
    expect(paths(sc03(edits("src/auth/a.ts", "yarn.lock")))).toBe(
      "✅ 1 of 2 changed paths are inside its scope; 1 is a lockfile or generated file outside the allowed paths, which is no finding.",
    );
    expect(paths(sc03(edits("src/auth/a.ts", "yarn.lock", "go.sum")))).toBe(
      "✅ 1 of 3 changed paths are inside its scope; 2 are lockfiles or generated files outside the allowed paths, which are no findings.",
    );
  });

  it("lists what is outside with one hint, counts the generated files, and not again under Messages", () => {
    const report = sc03(edits("src/x.ts", "src/auth/keys.ts", "src/auth/a.ts", "yarn.lock"));
    expect(paths(report)).toBe(
      [
        "2 of 4 changed paths are outside its scope:",
        "",
        "- ⚠️ **SC03** `src/x.ts`: not in the allowed paths",
        "- ⚠️ **SC03** `src/auth/keys.ts`: protected",
        "",
        HINT,
        "",
        "1 more is a lockfile or generated file outside the allowed paths, which is no finding.",
      ].join("\n"),
    );
    expect(rendered(report).messages).not.toContain("TASK_CONTRACT_SC03");
    for (const glob of [...LISTS.allowedPaths]) expect(rendered(report).markdown).not.toContain(glob);
  });

  it("lists a protected lockfile like any other path, and does not count it as left out", () => {
    const lists = { allowedPaths: ["src/auth/**"], protectedPaths: ["yarn.lock"] };
    const section = paths(sc03(edits("src/auth/a.ts", "yarn.lock"), { lists }));
    expect(section).toContain("1 of 2 changed paths are outside its scope:\n\n- ⚠️ **SC03** `yarn.lock`: protected\n");
    expect(section).not.toContain("lockfile or generated file");
    expect(section).not.toContain("✅");
  });

  it("says why nothing was checked; an error stays under Messages too", () => {
    const none = rendered(sc03("outside", { lists: {} }));
    expect(none.section).toContain(
      "Paths not checked: the contract names no allowed and no protected paths.\n\nHint: Name the paths",
    );
    expect(none.messages).not.toContain("TASK_CONTRACT_SCOPE_NOT_CHECKED");
    const error = rendered(sc03(null, { source: "app", policy: specPolicy({ SC03: "block" }) }));
    expect(error.section).toContain("Paths not checked: the diff is unavailable.");
    expect(error.messages).toContain("so this fails the check");
    const off = rendered(sc03("outside", { policy: specPolicy({ SC03: "off" }) }));
    expect(off.section).toMatch(/Paths not checked: the org policy switches this check off\.$/);
  });

  it("names the signals whose block was lowered", () => {
    const applies = "which applies only to a contract from pharn.dev or one a reviewer approved.";
    const run = (signals: Parameters<typeof specPolicy>[0], approval?: ContractApproval) =>
      rendered(sc03("outside", { policy: specPolicy(signals), ...(approval === undefined ? {} : { approval }) }))
        .section;
    expect(run({ SC03: "block" })).toContain(`The org policy sets SC03 to block, ${applies}`);
    expect(run({ SC02: "block", SC03: "block" })).toContain(`The org policy sets SC02 and SC03 to block, ${applies}`);
    expect(run({ SC03: "block" }, STANDS)).not.toContain(applies);
    expect(run({ SC03: "block" }, STANDS)).toContain("- ❌ **SC03** `src/billing/pay.ts`");
  });
});

describe("the approval", () => {
  it("one that stands is the first line after the contract's, and pings nobody", () => {
    const { section, messages } = rendered(sc03("inside", { approval: STANDS }));
    expect(section.startsWith("✅ `Reviewer-1` approved this contract with `pharn/contract-approved`.\n\n")).toBe(true);
    expect(messages).not.toContain("APPROVAL");
    expect(rendered(sc03("inside", { approval: STANDS, source: "app" })).section).toContain(
      "✅ `Reviewer-1` approved the contract in the pull request description with `pharn/contract-approved`.",
    );
  });

  it("any other is a message, with a contract and without one", () => {
    const changed: ContractApproval = { state: "unusable", reason: "changed" };
    const run = rendered(sc03("inside", { approval: changed }));
    expect(run.section).not.toContain("approved");
    expect(run.messages).toContain("no longer holds that contract");
    expect(run.messages).toContain("Ask a reviewer who is not the author to read the contract");
    const gone = check(input({ taskContract: { source: "none", reason: "no-block", approval: changed } }));
    expectValidReport(gone);
    expect(rendered(gone).messages).toContain("no longer holds that contract");
    expect(rendered(sc03("inside", { approval: { state: "not-counted" } })).messages).toContain(
      "does not count as an approval of the task contract",
    );
  });
});

describe("how much is listed", () => {
  const many = (n: number) => edits(...Array.from({ length: n }, (_, i) => `x/${i}.ts`));

  it("20 of each signal, or fewer to fit the comment, and the rest is counted for each", () => {
    const criteria = { AC1: Array.from({ length: 30 }, (_, i) => `t${i}`) };
    const report = sc03(many(250), {
      contract: { ...contractOf(criteria), ...LISTS },
      extra: {
        junit: parseJunitSources({ files: [{ path: "j.xml", text: "<testsuite><testcase name='x'/></testsuite>" }] }),
      },
    });
    expect(report.spec?.signalsOmitted).toBe(80);
    const lines = (id: string, maxRows?: number) =>
      rendered(report, maxRows).section.match(new RegExp(`\\*\\*${id}\\*\\*`, "g"))?.length ?? 0;
    expect([lines("SC02"), lines("SC03")]).toEqual([20, 20]);
    expect([lines("SC02", 5), lines("SC03", 5)]).toEqual([5, 5]);
    expect(rendered(report).section).toContain("_…and 10 more findings (report.json lists at most 200)._");
    expect(rendered(report).section).toContain("_…and 230 more findings (report.json lists at most 200)._");
    // With nothing listed the message comes back, so the reason is never lost.
    expect(rendered(report, 0).messages).toContain("TASK_CONTRACT_SC03");
  });

  it("blocks first", () => {
    const report = sc03(many(3), { source: "app", policy: specPolicy({ SC03: "block" }) });
    const last = report.spec?.signals[2];
    if (last === undefined) throw new Error("no signal");
    const signals = (report.spec?.signals ?? []).map((s) => (s === last ? s : { ...s, severity: "warn" as const }));
    const { section } = rendered({ ...report, spec: { ...report.spec, signals } } as Report, 1);
    expect(section).toContain("- ❌ **SC03** `x/2.ts`");
    expect(section).not.toContain("x/0.ts");
  });
});

it("keeps hostile paths inside their code span", () => {
  const hostile = ["a` <img src=x> `b", "x | y", "@octocat closes #1", "](http://evil.example)", "a\nb"];
  const section = paths(sc03(edits(...hostile)));
  const lines = section.split("\n").filter((line) => line.startsWith("- "));
  expect(lines).toHaveLength(hostile.length);
  for (const line of lines) {
    // One fence of backticks, the same at both ends, that nothing between them closes.
    const [, fence = "", inner = ""] = /^- ⚠️ \*\*SC03\*\* (`+)(.*)\1: not in the allowed paths$/.exec(line) ?? [];
    expect(fence, line).not.toBe("");
    expect(inner.match(/`+/g) ?? []).not.toContain(fence);
  }
});

it("a report another build or a hand wrote shows none of the text this code does not know", () => {
  const report = check(input());
  expectValidReport(report);
  const marked = "SEEDED";
  for (const extra of [
    { scope: marked, approval: marked },
    { scope: { checked: marked, reason: marked }, approval: { state: marked, by: marked, reason: marked } },
    { scope: { checked: false, reason: "constructor" }, approval: { state: "stands", by: `${marked} x` } },
    {
      scope: { checked: true, paths: marked, outside: 1, generated: marked },
      approval: { state: "unusable", by: marked },
    },
    {
      scope: { checked: true, paths: 1, outside: 1 },
      signals: [
        { id: "SC03", severity: "warn", path: marked, rule: "toString" },
        { id: "SC03", severity: marked, path: marked, rule: "protected" },
        { id: "SC03", severity: "warn", path: { a: marked }, rule: "protected" },
      ],
    },
  ]) {
    const spec = { source: "app", taskId: "T", counts: {}, signals: [], ...extra };
    const { markdown } = rendered({ ...report, spec } as unknown as Report);
    expect(markdown).toContain("### 📋 Spec");
    expect(markdown).not.toContain(marked);
  }
});
