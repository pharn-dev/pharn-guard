import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  checkFixTaskScope,
  FIX_TASK_MAX_UNITS,
  FIX_TASK_PATTERNS,
  type FixTask,
  fixTaskMismatch,
  parseFixTask,
} from "../src/spec/fixTask.js";
import { FIXTURES, fixture } from "./helpers.js";
import { INCIDENT, TASK_ID, task, unattended } from "./unattended-run.js";

// CORE-481: the reader of an incident's fix task is hand-written, so it is held against schema/fix-task.v1.json here.

type Json = Record<string, unknown>;
const schema = JSON.parse(readFileSync(new URL("../../../schema/fix-task.v1.json", import.meta.url), "utf8")) as Json;
const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(schema);
const documents = (["valid", "invalid"] as const).flatMap((kind) =>
  readdirSync(`${FIXTURES}fix-task/${kind}`)
    .filter((name) => name.endsWith(".json"))
    .map((name): [string, string] => [`${kind}/${name}`, fixture(`fix-task/${kind}/${name}`)]),
);
const TASK = JSON.parse(unattended("task.json")) as Json;

/** Every document one change away from `value`: a key dropped, an unknown key added, or a value replaced. */
function* mutants(value: unknown, rebuild: (next: unknown) => unknown): Generator<unknown> {
  for (const other of [null, "", "x y", -1, 1.5, 2 ** 60, true, [], {}]) yield rebuild(other);
  if (Array.isArray(value)) {
    yield rebuild([...value, ...value]);
    for (const [i, item] of value.entries()) yield* mutants(item, (next) => rebuild(value.with(i, next)));
  } else if (typeof value === "object" && value !== null) {
    yield rebuild({ ...value, extra: 1 });
    for (const [key, item] of Object.entries(value)) {
      yield rebuild(Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)));
      yield* mutants(item, (next) => rebuild({ ...value, [key]: next }));
    }
  }
}

describe("parseFixTask", { timeout: 60_000 }, () => {
  it("takes exactly the incident tasks the schema accepts, over every fixture", () => {
    expect(documents.length).toBeGreaterThan(60);
    for (const [name, text] of documents) {
      const document = JSON.parse(text) as Json;
      expect(parseFixTask(text) !== undefined, name).toBe(validate(document) && document.source === "incident");
    }
  });

  it("agrees with the schema on every document one change away from three valid ones", () => {
    let accepted = 0;
    let refused = 0;
    for (const name of ["incident-observatory-example", "incident-no-pr", "incident-sentry-public"]) {
      const valid = JSON.parse(fixture(`fix-task/valid/${name}.json`)) as Json;
      for (const mutant of mutants(valid, (next) => next)) {
        const text = JSON.stringify(mutant);
        const bySchema = validate(mutant) as boolean;
        if (bySchema) accepted++;
        else refused++;
        expect(parseFixTask(text) !== undefined, text.slice(0, 2000)).toBe(bySchema);
      }
    }
    expect(accepted).toBeGreaterThan(5);
    expect(refused).toBeGreaterThan(500);
  });

  it("spells every grammar as the schema does", () => {
    const inSchema = new Set<string>();
    JSON.stringify(schema, (key, value: unknown) => {
      if (key === "pattern" && typeof value === "string") inSchema.add(value);
      return value;
    });
    for (const [name, pattern] of Object.entries(FIX_TASK_PATTERNS)) expect(inSchema.has(pattern), name).toBe(true);
  });

  it("refuses what a schema cannot say: another repository in allowed_actions, another nonce, a key given twice", () => {
    const actions = TASK.allowed_actions as Json;
    const other = { ...TASK, allowed_actions: { ...actions, repository: "acme/other" } };
    expect(validate(other)).toBe(true);
    expect(parseFixTask(JSON.stringify(other))).toBeUndefined();
    const fenced = JSON.parse(fixture("fix-task/valid/incident-observatory-example.json")) as Json;
    const nonce = { ...fenced, nonce: "0123456789abcdef" };
    expect(validate(nonce)).toBe(true);
    expect(parseFixTask(JSON.stringify(nonce))).toBeUndefined();
    const text = unattended("task.json");
    // The key goes in right after the document's opening brace.
    const withKey = (key: string) => `{ ${key},${text.slice(1)}`;
    expect(text.startsWith("{")).toBe(true);
    expect(JSON.parse(withKey('"a": 1'))).toEqual({ a: 1, ...TASK });
    expect(parseFixTask(withKey('"allowed_paths": ["src/"]'))).toBeUndefined();
    expect(parseFixTask(withKey('"__proto__": {}'))).toBeUndefined();
  });

  it("refuses text that is no JSON or longer than the cap", () => {
    for (const text of ["", "{", "null", "[]", '"x"']) expect(parseFixTask(text), text).toBeUndefined();
    const text = unattended("task.json");
    expect(parseFixTask(text.padEnd(FIX_TASK_MAX_UNITS))).toBeDefined();
    expect(parseFixTask(text.padEnd(FIX_TASK_MAX_UNITS + 1))).toBeUndefined();
  });
});

describe("fixTaskMismatch", () => {
  const pull = {
    taskId: TASK_ID,
    incident: INCIDENT,
    repository: "acme/widgets",
    repositoryId: 42,
    headRef: "pharn-fix/invoice",
  };

  it("takes the task of this pull request, the repository's name in any case and with no id in the event", () => {
    expect(fixTaskMismatch(task(), pull)).toBeUndefined();
    expect(fixTaskMismatch(task(), { ...pull, repository: "Acme/Widgets", repositoryId: undefined })).toBeUndefined();
  });

  it.each([
    ["other-task", { taskId: "ft_other" }],
    ["other-task", { taskId: TASK_ID.toLowerCase() }],
    ["other-repository", { repository: "acme/other" }],
    ["other-repository", { repository: "" }],
    ["other-repository", { repositoryId: 43 }],
    ["other-incident", { incident: "INC-1" }],
    ["other-incident", { incident: INCIDENT.toLowerCase() }],
    ["other-branch", { headRef: "feature" }],
    ["other-branch", { headRef: "x/pharn-fix/invoice" }],
    ["other-branch", { headRef: undefined }],
    ["other-branch", { headRef: ["pharn-fix/invoice"] }],
  ])("%s: %o", (reason, change) => {
    expect(fixTaskMismatch(task(), { ...pull, ...change })).toBe(reason);
  });

  it("a task that allows no pull request fits none", () => {
    expect(fixTaskMismatch({ ...task(), mayOpenPullRequest: false }, pull)).toBe("no-pull-request-allowed");
  });
});

describe("checkFixTaskScope: allowed_paths are literal", () => {
  const edits = (...paths: string[]) =>
    paths.map((path) => ({ path, oldPath: path, status: "modified" as const, addedLines: [1] }));
  const outside = (allowedPaths: string[], ...paths: string[]) => {
    const scope = checkFixTaskScope({ ...task(), allowedPaths } as FixTask, edits(...paths));
    if (!scope.checked) throw new Error(scope.reason);
    expect(scope.generated).toBe(0);
    return scope.findings.map((finding) => finding.path);
  };

  it("brackets, parentheses, dots and dollars are plain characters", () => {
    const allowed = ["app/[id]/page.tsx", "app/(shop)/", "app/routes/posts.$postId.tsx"];
    expect(outside(allowed, "app/[id]/page.tsx", "app/(shop)/cart.ts", "app/routes/posts.$postId.tsx")).toEqual([]);
    const near = ["app/i/page.tsx", "app/[id]/page_tsx", "app/shop/cart.ts", "app/routes/postsx$postId.tsx"];
    expect(outside(allowed, ...near)).toEqual(near);
  });

  it("only an entry that ends in / is a directory, and it is no name prefix", () => {
    const paths = ["src/a/x.ts", "src/a/b/y.ts", "src/ab/x.ts", "src/b/x.ts", "src/A/x.ts", "src/a"];
    expect(outside(["src/a/", "src/b"], ...paths)).toEqual(["src/ab/x.ts", "src/b/x.ts", "src/A/x.ts", "src/a"]);
  });

  it("lockfiles, snapshots and generated files count", () => {
    const files = ["pnpm-lock.yaml", "src/x.generated.ts", "src/__snapshots__/x.snap"];
    expect(outside(["src/a.ts"], ...files)).toEqual(files);
  });

  it("no list, or no diff, is not checked", () => {
    const { allowedPaths: _list, ...none } = task();
    expect(checkFixTaskScope(none, [])).toEqual({ checked: false, reason: "no-scope" });
    expect(checkFixTaskScope(task(), null)).toEqual({ checked: false, reason: "no-diff" });
  });
});
