import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Report } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sideFiles } from "../../core/test/dependencies-helpers.js";
import { expectValidReport } from "../../core/test/schema.js";
import { runGit, runGitBatch } from "../../node-io/src/io.js";
import { harness, PR_CONTEXT } from "./harness.js";

// The three lookup gaps left by CORE-1248, in the Action: each fixture case is committed to a real temporary repository
// as a base and a head commit, and the registry is a fake that records every request and answers 404 to all of them. A
// private name must get no request; the public names beside it must get exactly one each.

const FIXTURES = new URL("../../../fixtures/dependencies/", import.meta.url).pathname;
const HOST = "npm.corp.example";
const UI = "packages/ui/package.json";
const ENV = {
  ...process.env,
  GIT_AUTHOR_DATE: "2026-11-08T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-11-08T00:00:00Z",
};

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-lookup-gaps-")));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A repository with the case's base and head commits; the sibling manifests are in both unless `addSiblings`. */
function repository(name: string, addSiblings = false) {
  const dir = mkdtempSync(join(root, "repo-"));
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: ENV }).trim();
  const commit = (...sides: string[]) => {
    for (const side of sides) {
      for (const file of sideFiles(`${FIXTURES}${name}/${side}`)) {
        mkdirSync(dirname(join(dir, file.path)), { recursive: true });
        writeFileSync(join(dir, file.path), file.text);
      }
    }
    sh("add", "-A");
    sh("commit", "-q", "-m", sides.join(" "));
    return sh("rev-parse", "HEAD");
  };
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "test@example.com");
  sh("config", "user.name", "test");
  sh("config", "commit.gpgsign", "false");
  const base = addSiblings ? commit("base") : commit("base", "siblings");
  return { dir, base, head: commit("head", "siblings") };
}

async function actionRun(
  repo: { dir: string; base: string; head: string },
  inputs: Record<string, string> = {},
  failRead: (input: string) => boolean = () => false,
) {
  const { run } = await import("../src/run.js");
  const h = harness({
    context: {
      ...PR_CONTEXT,
      sha: repo.head,
      payload: { pull_request: { number: 7, base: { sha: repo.base }, head: { sha: repo.head } } },
    } as never,
    inputs: { policy: "never", upload: "never", comment: "false", dependencies: "lookup", ...inputs },
  });
  const calls: string[] = [];
  const reads: string[] = [];
  Object.assign(h.deps, {
    git: (args: string[]) => runGit(repo.dir, args),
    gitBatch: async (args: string[], input: string) => {
      reads.push(input);
      if (failRead(input)) throw new Error("git failed");
      return runGitBatch(repo.dir, args, input);
    },
    fetch: async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    },
  });
  await run(h.deps);
  const text = h.written[h.outputs["report-path"] ?? ""];
  if (text === undefined) throw new Error(`no report was written; failed: ${JSON.stringify(h.failed)}`);
  const report = JSON.parse(text) as Report;
  expectValidReport(report);
  return { h, report, calls: calls.sort(), reads, text };
}

const npm = (name: string) => `https://registry.npmjs.org/${name}`;

describe("action: the dependency lookups send no private name", { timeout: 120_000 }, () => {
  const cases: Array<[string, string[]]> = [
    ["lookups-public-copy/npm", [npm("fresh-pkg")]],
    ["lookups-public-copy/pnpm", [npm("fresh-pkg")]],
    ["lookups-public-copy/yarn-classic", [npm("fresh-pkg")]],
    ["lookups-public-copy/uv", ["https://pypi.org/pypi/fresh-py/json"]],
    ["lookups-workspace-sibling/npm", [npm("left-pad")]],
    ["lookups-workspace-sibling/pnpm", [npm("left-pad")]],
    ["lookups-workspace-sibling/yarn-berry", [npm("left-pad")]],
    ["lookups-workspace-sibling/uv", ["https://pypi.org/pypi/idna/json"]],
    ["lookups-yarn-alias/classic", [npm("left-pad")]],
    ["lookups-yarn-alias/npm-v1", [npm("left-pad")]],
    ["lookups-yarn-alias/berry", [npm("left-pad")]],
  ];
  for (const [name, expected] of cases) {
    it(`${name}: asks only for the public package, with and without the private host allowed`, async () => {
      const repo = repository(name);
      for (const inputs of [{}, { "dependency-allowed-hosts": HOST }]) {
        const { report, calls, text } = await actionRun(repo, inputs);
        expect(calls).toEqual(expected);
        expect(calls.some((url) => url.includes("corp") || url.includes("hostless"))).toBe(false);
        expect(report.dependencies?.lookups).toBe("done");
        expect(report.dependencies?.signals.filter((s) => s.id === "D01")).toHaveLength(1);
        expect(report.dependencies?.unread).toBeUndefined();
        expect(text).not.toContain(HOST);
      }
    });
  }

  it("still asks for a sibling the pull request itself adds", async () => {
    const { calls, report } = await actionRun(repository("lookups-workspace-sibling/npm", true));
    expect(calls).toEqual([npm("corp-ui"), npm("left-pad")]);
    expect(report.dependencies?.signals.filter((s) => s.id === "D01").map((s) => s.name)).toEqual([
      "corp-ui",
      "left-pad",
    ]);
  });

  it("asks for the sibling, as before, and fails nothing more when its manifest cannot be read", async () => {
    const repo = repository("lookups-workspace-sibling/npm");
    const { h, calls, report } = await actionRun(repo, {}, (input) => input.includes(UI));
    expect(calls).toEqual([npm("corp-ui"), npm("left-pad")]);
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")).toEqual([]);
    expect(h.infos.some((line) => line.includes("workspace package manifests"))).toBe(true);
  });

  it("reads no sibling manifest without lookups, nor when no added package is linked", async () => {
    const off = await actionRun(repository("lookups-workspace-sibling/npm"), { dependencies: "auto" });
    expect(off.calls).toEqual([]);
    expect(off.reads.some((input) => input.includes(UI))).toBe(false);
    const none = await actionRun(repository("lookups-public-copy/npm"));
    expect(none.h.infos.some((line) => line.includes("workspace package manifests"))).toBe(false);
  });
});

// The spellings that kept an added public package out of the lookups: a direct URL on the public registry and an `npm:`
// spec with no package name. The fake registry knows nothing, so each request the Action makes is also one D01.
describe("action: the lookups ask for the package an added spec installs", { timeout: 120_000 }, () => {
  const pypi = (name: string) => `https://pypi.org/pypi/${name}/json`;
  const cases: Array<[string, string[]]> = [
    ["lookups-registry-url/npm", [npm("fresh-pkg"), npm("fresh-target")]],
    ["lookups-registry-url/uv", [pypi("fresh-py"), pypi("fresh-source")]],
    ["lookups-registry-url/pip", [pypi("fresh-py"), pypi("fresh-target")]],
    ["lookups-npm-range/yarn-berry", [npm("fresh-range"), npm("fresh-tag"), npm("fresh-version")]],
    ["lookups-npm-range/npm", [npm("1.0.0"), npm("latest")]],
    ["lookups-npm-range/pnpm", ["1.0.0", "2.0.0", "fresh-alias", "fresh-range", "fresh-version"].map(npm)],
  ];
  for (const [name, expected] of cases) {
    it(`${name}: requests each public package once and no private name`, async () => {
      const { report, calls, text } = await actionRun(repository(name));
      expect(calls).toEqual(expected);
      expect(calls.some((url) => url.includes("corp"))).toBe(false);
      expect(report.verdict).toBe("fail");
      expect(report.dependencies?.lookups).toBe("done");
      expect(report.dependencies?.unread).toBeUndefined();
      expect(report.dependencies?.signals.some((s) => s.id === "D01")).toBe(true);
      expect(text).not.toContain("corp.example");
    });
  }

  it("requirements-line-ends: requests what pip or uv would ask for, and no directory or local file", async () => {
    const { report, calls, text } = await actionRun(repository("requirements-line-ends"));
    const ends = ["cr", "ff", "fs", "gs", "include", "joined", "ls", "nel", "ps", "rs", "space", "vt"];
    expect(calls).toEqual([...ends.map((end) => pypi(`fresh-${end}`)), pypi("requests")]);
    expect(calls.some((url) => url.includes("corp"))).toBe(false);
    expect(report.dependencies?.unread).toBeUndefined();
    expect(report.dependencies?.signals.filter((s) => s.id === "D05")).toHaveLength(4);
    expect(text).not.toContain("evil.example");
  });

  it("requirements-variables: fails a name the run decides, and sends nothing of a name it is part of", async () => {
    const { report, calls, text } = await actionRun(repository("requirements-variables"));
    expect(calls).toEqual(["fresh-location", "fresh-marker", "fresh-version", "idna", "requests"].map(pypi));
    expect(report.verdict).toBe("fail");
    expect(report.dependencies?.unread).toBeUndefined();
    expect(text).not.toContain("${");
  });

  it("requirements-includes: requests what an included file newly installs, and nothing a constraints file names", async () => {
    const changed = await actionRun(repository("requirements-includes/changed"));
    expect(changed.calls).toEqual(["fresh-dep", "fresh-nested"].map(pypi));
    expect(changed.report.dependencies?.signals.filter((s) => s.id === "D05")).toHaveLength(3);
    expect(changed.text).not.toContain("evil.example");
    const added = await actionRun(repository("requirements-includes/added"));
    expect(added.calls).toEqual(["fresh-kept", "fresh-limit", "fresh-tool"].map(pypi));
    expect(added.report.dependencies?.unread).toBeUndefined();
  });

  it("lookups-moved-source/uv: requests what the lockfile newly takes from PyPI, and no private name", async () => {
    const { report, calls } = await actionRun(repository("lookups-moved-source/uv"));
    expect(calls).toEqual(["moved-git", "moved-index", "moved-member"].map(pypi));
    expect(report.dependencies?.signals.filter((s) => s.id === "D01")).toHaveLength(3);
  });

  it("registry-hosts: fails a source on the other ecosystem's host with no request", async () => {
    for (const name of ["npm", "pip"]) {
      const { report, calls } = await actionRun(repository(`registry-hosts/${name}`), { dependencies: "auto" });
      expect(calls).toEqual([]);
      expect(report.verdict).toBe("fail");
      expect(report.dependencies?.signals.map((s) => s.id)).toEqual(["D05", "D05"]);
    }
  });

  it("makes no request for them without lookups", async () => {
    for (const mode of ["auto", "never"]) {
      const { calls } = await actionRun(repository("lookups-registry-url/npm"), { dependencies: mode });
      expect(calls).toEqual([]);
    }
  });
});

// An existing dependency pointed at another package. The retargeted fixtures hold private names beside the public ones, and
// the `-bump` ones change versions only (`workspace:*` to a range included), so they must cause no request at all.
describe("action: the lookups ask for the other package a changed spec installs", { timeout: 120_000 }, () => {
  const named = ["fresh-alias", "fresh-override", "fresh-own", "fresh-url"].map(npm);
  const hostless = ["fresh-alias", "fresh-override", "fresh-url"].map(npm);
  const managers: Array<[string, string[]]> = [
    ["npm", named],
    ["yarn-classic", named],
    ["pnpm", hostless],
    ["yarn-berry", hostless],
  ];
  for (const [manager, expected] of managers) {
    it(`${manager}: requests each such package once, no private name, and nothing for a version change`, async () => {
      const retargeted = repository(`lookups-changed-spec/${manager}`);
      for (const inputs of [{}, { "dependency-allowed-hosts": HOST }]) {
        const { report, calls } = await actionRun(retargeted, inputs);
        expect(calls).toEqual(expected);
        expect(report.verdict).toBe("fail");
        expect(report.dependencies?.lookups).toBe("done");
        expect(report.dependencies?.signals.filter((s) => s.id === "D01")).toHaveLength(expected.length);
      }
      const off = await actionRun(retargeted, { dependencies: "auto" });
      expect(off.calls).toEqual([]);
      const bump = await actionRun(repository(`lookups-changed-spec/${manager}-bump`), {
        "dependency-allowed-hosts": HOST,
      });
      expect(bump.calls).toEqual([]);
      expect(bump.report.dependencies?.lookups).toBe("done");
      expect(bump.report.dependencies?.signals).toEqual([]);
      expect(bump.reads.some((input) => input.includes(UI))).toBe(false);
    });
  }
});

// What pnpm installs where the package.json does not say it: catalog entries, overrides and package extensions.
describe("action: the lookups ask for what pnpm installs for a catalog: dependency", { timeout: 120_000 }, () => {
  const cases: Array<[string, string[]]> = [
    ["catalog-only", ["fresh-alias", "fresh-url"]],
    // The key of an alias behind `catalog:` is sent as for any added dependency (docs/LIMITS.md).
    [
      "manifest",
      ["corp-local", "corp-scoped", "fresh-alias", "fresh-extension", "fresh-local", "fresh-override", "fresh-own"],
    ],
    ["workspace-override", ["fresh-override"]],
    // A lockfile planted beside a project says that another package is installed; pnpm reads the one at the root.
    ["planted-lockfile", ["chalk", "evil"]],
    ["catalog-only-bump", []],
    ["manifest-bump", []],
    ["extension-moved", []],
  ];
  for (const [name, expected] of cases) {
    it(`${name}: requests ${expected.length === 0 ? "nothing" : "each package once"}`, async () => {
      const { report, calls } = await actionRun(repository(`lookups-pnpm-catalog/${name}`));
      expect(calls).toEqual(expected.map(npm));
      expect(report.dependencies?.lookups).toBe("done");
      // One finding for a dependency whose own name and target are both unknown.
      const lines = new Set(report.dependencies?.signals.map((s) => `${s.id} ${s.path}:${s.line}`));
      expect(report.dependencies?.signals).toHaveLength(lines.size);
      expect(lines.size > 0).toBe(expected.length > 0);
    });
  }
});
