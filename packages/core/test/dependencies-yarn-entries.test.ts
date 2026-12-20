import { describe, expect, it } from "vitest";
import type { CheckInput } from "../src/check.js";
import { lockChanges } from "../src/dependencies/compare.js";
import { checkIncompleteMessage } from "../src/dependencies/messages.js";
import { selectDependencyPaths } from "../src/dependencies/paths.js";
import { isNestedAlias } from "../src/dependencies/specs.js";
import type { ParsedLockfile } from "../src/dependencies/types.js";
import { parseYarnLock } from "../src/dependencies/yarnLock.js";
import { yarnLockfileName } from "../src/dependencies/yarnRc.js";
import { parseUnifiedDiff } from "../src/diff/unified.js";
import type { TestSourceDropReason } from "../src/testSources.js";
import { dependencyCase, run } from "./dependencies-helpers.js";

// What a yarn install reads besides the sources of the yarn.lock entries: the lockfile a `.yarnrc.yml` names instead, a
// dependency only another entry names, the workspace a relative patch is bound to, and the archive URL of a `jsr:`
// package. What yarn does with each was checked with real installs of 1.22.22, 2.4.3, 3.8.7 and 4.19.0.

const URL_OUT = "a URL outside the allowed registries";
const UNLISTED = (from: string) => `an entry depends on it from ${from} and the lockfile has no entry for it`;

const unreadOf = (input: CheckInput) => run(input).dependencies?.unread;
const signalsOf = (input: CheckInput) =>
  (run(input).dependencies?.signals ?? []).map((s) => [s.id, s.path, s.name, s.detail]);

describe("a .yarnrc.yml that gives yarn's lockfile another name (fixtures/dependencies/yarn-lockfile-name)", () => {
  const RC = [{ path: ".yarnrc.yml", reason: "unparsable" }];

  it("must trigger: the setting, the lockfile it names with the setting there before, and a manifest it governs", () => {
    expect(unreadOf(dependencyCase("yarn-lockfile-name/setting"))).toEqual(RC);
    // The settings file is a directory below the lockfile: yarn reads it when it runs there.
    expect(unreadOf(dependencyCase("yarn-lockfile-name/lockfile-only"))).toEqual([
      { path: "app/.yarnrc.yml", reason: "unparsable" },
    ]);
    expect(unreadOf(dependencyCase("yarn-lockfile-name/manifest-only"))).toEqual(RC);
    const report = run(dependencyCase("yarn-lockfile-name/lockfile-only"));
    expect(report.verdict).toBe("fail");
    const [message, ...more] = report.messages.filter((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE");
    expect([message?.level, more]).toEqual(["error", []]);
    expect(message?.text).toContain("keep the lockfile in `yarn.lock`");
    // The name is the repository's text, so it is not repeated.
    expect(JSON.stringify(report.dependencies)).not.toContain("deps.lock");
  });

  it("must not trigger: no setting, a comment about it, or a change of none of the files it concerns", () => {
    const control = run(dependencyCase("yarn-lockfile-name/control"));
    expect([control.dependencies?.signals, control.dependencies?.unread]).toEqual([[], undefined]);
    expect(run(dependencyCase("yarn-lockfile-name/control-unrelated")).dependencies).toBeUndefined();
  });

  /** The check of a change to `path`, with the repository's `.yarnrc.yml` files as given: their text, or why unread. */
  const judged = (path: string, rcs: Record<string, string | { dropped: TestSourceDropReason }>, status = "") => {
    const head = Object.entries(rcs);
    return unreadOf({
      ...dependencyCase("yarn-lockfile-name/control-unrelated"),
      diff: { text: `diff --git a/${path} b/${path}\n${status}--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-a\n+b\n` },
      repoFiles: [path, ...Object.keys(rcs)],
      dependencySources: {
        base: { files: [], dropped: [] },
        head: {
          files: head.flatMap(([at, text]) => (typeof text === "string" ? [{ path: at, text }] : [])),
          dropped: head.flatMap(([at, text]) => (typeof text === "string" ? [] : [{ path: at, reason: text.dropped }])),
        },
      },
    })?.map((file) => `${file.path} ${file.reason}`);
  };

  it("finds the named lockfile in any directory, letter case and status, and only that file", () => {
    const rc = { ".yarnrc.yml": "lockfileFilename: locks/deps.lock\n" };
    const named = [".yarnrc.yml unparsable"];
    for (const path of ["locks/deps.lock", "deps.lock", "a/b/deps.lock", "Deps.Lock"]) {
      expect(judged(path, rc), path).toEqual(named);
    }
    expect(judged("deps.lock", rc, "new file mode 100644\n")).toEqual(named);
    expect(judged("deps.lock", rc, "deleted file mode 100644\n")).toEqual(named);
    for (const path of ["README.md", "locks/deps.lock.md", "locks"]) expect(judged(path, rc), path).toBeUndefined();
    expect(judged("node_modules/x/.yarnrc.yml", { "node_modules/x/.yarnrc.yml": "lockfileFilename: a\n" })).toBe(
      undefined,
    );
  });

  it("counts a settings file that was not read whatever the change touches, unless it is not there", () => {
    const dropped = (reason: TestSourceDropReason) => ({ "app/.yarnrc.yml": { dropped: reason } });
    for (const reason of ["too-large", "binary", "over-file-cap", "over-total-cap"] as const) {
      // The lockfile it names can be anywhere, so a change elsewhere counts too.
      for (const path of ["app/src/x.lock", "app/.yarnrc.yml", "lib/x.lock"]) {
        expect(judged(path, dropped(reason)), path).toEqual([`app/.yarnrc.yml ${reason}`]);
      }
    }
    expect(judged("app/src/x.lock", dropped("missing"))).toBeUndefined();
  });

  it("names the caps of the settings files, which are not those of the manifests and lockfiles", () => {
    const text = (reason: string) => checkIncompleteMessage([{ path: "a/.yarnrc.yml", reason }]).text;
    expect(text("over-file-cap")).toContain("past the 1000-file cap for settings files");
    expect(text("too-large")).toContain("over the 1 MiB cap for one settings file");
    expect(text("over-total-cap")).toContain("past the 8 MiB cap for settings files");
    expect(checkIncompleteMessage([{ path: "yarn.lock", reason: "over-file-cap" }]).text).toContain(
      "past the 100-file cap for one side",
    );
  });

  it("takes a text that names a file beside it for the target of a symbolic link", () => {
    const at = (target: string, file: string) =>
      judged("app/x.lock", { "app/.yarnrc.yml": target, [file]: "nodeLinker: pnp\n" });
    const unread = ["app/.yarnrc.yml unparsable"];
    expect(at("a: b", "app/a: b")).toEqual(unread);
    expect(at("../c: d/rc", "c: d/rc")).toEqual(unread);
    expect(at("./l: x/rc", "app/l: x")).toEqual(unread);
    expect(at("yarnPath: .yarn/releases/yarn-3.8.7.cjs", "app/.yarn/releases/yarn-3.8.7.cjs")).toBeUndefined();
    expect(at("nodeLinker: pnp\n", "app/nodeLinker")).toBeUndefined();
    // Nothing beside the link has the first name of these: git tracks no `.git`, and the others leave the repository.
    for (const target of [".git/../a: b", "node_modules/../a: b", "/proc/self/cwd/a: b", "../../demo/a: b", "./a: b"]) {
      expect(at(target, "a: b"), target).toEqual(unread);
    }
    for (const text of ["# see https://yarnpkg.com\nnodeLinker: pnp\n", '"cacheFolder": ./a/b\n', "---\na: b/c\n"]) {
      expect(at(text, "app/x"), text).toBeUndefined();
    }
  });

  it("reads a link to another .yarnrc.yml as that file, and takes every other link for one it cannot tell", () => {
    const link = (target: string, root: string) =>
      judged("README.md", { "ex/a/.yarnrc.yml": target, ".yarnrc.yml": root, "ex/b": "../x" });
    expect(link("../../.yarnrc.yml", "nodeLinker: pnp\n")).toBeUndefined();
    const unread = ["ex/a/.yarnrc.yml unparsable"];
    // A name it cannot tell, a link to a link, a path through another link, and a path that has `..` after a name.
    const unknown = '"lockfile\\xZZ": a\n';
    expect(link("../../.yarnrc.yml", unknown)).toEqual([".yarnrc.yml unparsable", ...unread]);
    expect(link("../../.yarnrc.yml", "other/rc")).toEqual([".yarnrc.yml unparsable", ...unread]);
    for (const target of ["../b/.yarnrc.yml", "../c/../../.yarnrc.yml", "../../rc.yml", "../../../.yarnrc.yml"]) {
      expect(link(target, "nodeLinker: pnp\n"), target).toEqual(unread);
    }
    const named = { "ex/a/.yarnrc.yml": "../../.yarnrc.yml", ".yarnrc.yml": "lockfileFilename: deps.lock\n" };
    expect(judged("README.md", named)).toBeUndefined();
    expect(judged("deps.lock", named)).toEqual([".yarnrc.yml unparsable", ...unread]);
  });

  it("warns, and does not fail, when git could not read a settings file the change touches", () => {
    const input = dependencyCase("yarn-lockfile-name/setting");
    const report = run({
      ...input,
      dependencySources: { base: { unavailable: "no git" }, head: { unavailable: "no git" } },
    });
    expect(report.dependencies?.unread).toEqual([{ path: ".yarnrc.yml", reason: "unavailable" }]);
    expect(report.messages.find((m) => m.code === "DEPENDENCY_CHECK_INCOMPLETE")?.level).toBe("warn");
  });

  it("reads the name in the spellings yarn reads, and fails closed on one it cannot tell", () => {
    const named = { name: "deps.lock" };
    for (const text of [
      "lockfileFilename: deps.lock",
      "# a\nnodeLinker: pnp\r\n\r\nlockfileFilename : 'deps.lock' # b\r\n",
      '"lockfileFilename": "./cfg/Deps.lock"',
      '"lockfile\\u0046ilename": deps.lock',
      "\uFEFFlockfileFilename: deps.lock\n",
    ]) {
      expect(yarnLockfileName(text), text).toEqual(named);
    }
    expect(yarnLockfileName('"lockfileF\\x69lename": deps.lock')).not.toBeNull();
    for (const text of [
      '"lockfileF\\q69lename": deps.lock\n"lockfileF\\xZZ": a',
      "lockfileFilename deps.lock",
      "{lockfileFilename: deps.lock}",
      "a: &k lockfileFilename\n*k : deps.lock",
      "lockfileFilename: >-\n  deps.lock",
      'lockfileFilename: "$' + '{NAME:-deps.lock}"',
      "lockfileFilename:",
      "lockfileFilename: ..",
      "lockfileFilename: {a: b}",
      "__proto__:\n  lockfileFilename: deps.lock\n",
      "? lockfileFilename\n: deps.lock\n",
      // The target of a symbolic link, which is what git gives as its text.
      "settings/yarn.yml",
      // A blank that only looks like a space is part of the name, and yarn reads the last two by another grammar.
      "lockfileFilename: yarn.lock\u00a0\n",
      "lockfileFilename: yarn.lock\u2003# a\n",
      "# yarn lockfile v1\nlockfileFilename: yarn.lock\n",
      '# yarn lockfile v1\nlockfileFilename "deps.lock"\n',
    ]) {
      expect(yarnLockfileName(text), text).toBe("unknown");
    }
    for (const text of [
      "",
      "# only a comment\n",
      "lockfileFilename: yarn.lock\n",
      "# lockfileFilename: deps.lock\nnodeLinker: pnp\n",
      "a:\n  lockfileFilename: deps.lock\n",
      'logFilters:\n  - pattern: "a\\\\b"\n',
      // YAML the reader does not follow, with nothing in it that could spell the setting.
      "a: &x b\nc: *x\nd: >-\n  e\n",
      'a: &x "\\d+\\.\\[b"\nc: *x\n',
      // An empty document or mapping, with which yarn runs on its defaults.
      "{}\n",
      "---\n",
      "# a\n---\n{}\n",
      "null\n",
    ]) {
      expect(yarnLockfileName(text), text).toBeNull();
    }
  });

  it("reads every settings file at HEAD whatever the change touches, beside the files the change touches", () => {
    const diff = parseUnifiedDiff("diff --git a/a/b/x b/a/b/x\n--- a/a/b/x\n+++ b/a/b/x\n@@ -1 +1 @@\n-a\n+b\n");
    const others = Array.from({ length: 30 }, (_, i) => `z${String(i).padStart(2, "0")}/.yarnrc.yml`);
    const near = [".yarnrc.yml", "a/.yarnrc.yml", "a/b/.yarnrc.yml"];
    expect(selectDependencyPaths(diff, ["a/b/x", "node_modules/y/.yarnrc.yml", ...others, ...near])).toEqual({
      base: [],
      head: [],
      beside: [...near, ...others],
    });
    expect(selectDependencyPaths([], near)).toEqual({ base: [], head: [] });
    const lock = parseUnifiedDiff("diff --git a/a/yarn.lock b/a/yarn.lock\n--- a/a/yarn.lock\n+++ b/a/yarn.lock\n");
    expect(selectDependencyPaths(lock, ["a/yarn.lock", "a/package.json", "package.json"])).toEqual({
      base: ["a/yarn.lock"],
      head: ["a/yarn.lock"],
      beside: ["a/package.json"],
    });
  });
});

describe("a dependency only another yarn.lock entry names (fixtures/dependencies/yarn-entry-dependencies)", () => {
  it("must trigger: off the registries, in both formats, and a classic header with no resolved", () => {
    expect(signalsOf(dependencyCase("yarn-entry-dependencies"))).toEqual([
      ["D05", "berry-optional/yarn.lock", "evil", UNLISTED("a git repository")],
      ["D05", "berry/yarn.lock", "evil", UNLISTED(URL_OUT)],
      ["D05", "classic-header/yarn.lock", "evil", `resolved from ${URL_OUT}`],
      ["D05", "classic/yarn.lock", "evil", UNLISTED(URL_OUT)],
    ]);
  });

  it("must not trigger: a replaced one, a registry or workspace one, one that was there and one with an entry", () => {
    const report = run(dependencyCase("yarn-entry-dependencies"));
    const paths = [...(report.dependencies?.signals ?? []), ...(report.dependencies?.unread ?? [])].map((s) => s.path);
    expect(paths.filter((path) => path.startsWith("control-"))).toEqual([]);
    expect(JSON.stringify(report)).not.toContain("files.example");
  });

  it("accepts a URL on a private host the run allows", () => {
    const allowed = dependencyCase("yarn-entry-dependencies", {
      dependencySettings: { allowedHosts: ["files.example"] },
    });
    expect(signalsOf(allowed).map(([, path]) => path)).toEqual(["berry-optional/yarn.lock"]);
  });

  const HEAD = "__metadata:\n  version: 8\n\n";
  const entry = (header: string, resolution: string, fields = "") =>
    `"${header}":\n  version: 1.0.0\n  resolution: "${resolution}"\n${fields}  linkType: hard\n\n`;
  const unlisted = (text: string) => {
    const lock = parseYarnLock(text);
    return lock === null ? null : lock.entries.flatMap((e) => (e.unlisted ?? []).map((d) => `${d.name}@${d.spec}`));
  };

  it("replaces a dependency only by a resolution that names it, for every package or for its parent", () => {
    const control = dependencyCase("yarn-entry-dependencies");
    const withResolution = (key: string) => {
      const sources = control.dependencySources as Extract<CheckInput["dependencySources"], object>;
      const head = sources.head as { files: Array<{ path: string; text: string }>; dropped: [] };
      const files = head.files.map((file) =>
        file.path === "control-berry-overridden/package.json"
          ? { ...file, text: JSON.stringify({ name: "demo", resolutions: { [key]: "npm:1.3.0" } }) }
          : file,
      );
      const input = { ...control, dependencySources: { base: sources.base, head: { files, dropped: [] } } };
      return signalsOf(input).some(([, path]) => path === "control-berry-overridden/yarn.lock");
    };
    expect(["evil", "left-pad/evil", "left-pad@npm:1.3.0/evil"].map(withResolution)).toEqual([false, false, false]);
    // yarn 3 does not take `left-pad@1.3.0` for the npm package of that version.
    const others = ["other/evil", "evil2", "left-pad", "**/evil", "left-pad@npm:1.2.0/evil", "left-pad@1.3.0/evil"];
    expect(others.map(withResolution)).toEqual(others.map(() => true));
  });

  it("knows a dependency by the header yarn writes for it, bound to its package for a relative path", () => {
    const deps =
      '  dependencies:\n    a: "file:./a"\n    b: "git@git.example:x/b.git"\n    c: "npm:d@https://e.example/c.tgz"\n';
    const parent = entry("p@npm:^1", "p@npm:1.0.0", deps);
    expect(unlisted(`${HEAD}${parent}`)).toEqual([
      "a@file:./a",
      "b@git@git.example:x/b.git",
      "c@npm:d@https://e.example/c.tgz",
    ]);
    const headers =
      entry("a@file:./a::locator=p%40npm%3A1.0.0", "a@file:./a#./a::hash=1&locator=p%40npm%3A1.0.0") +
      entry("b@git@git.example:x/b.git", "b@git@git.example:x/b.git#commit=1") +
      entry("c@npm:d@https://e.example/c.tgz", "d@https://e.example/c.tgz");
    expect(unlisted(`${HEAD}${parent}${headers}`)).toEqual([]);
    // yarn finds neither of these: a path bound to another package, and a URL, which it never binds.
    for (const bound of ["::locator=q%40npm%3A1.0.0", "::locator=p@npm:1.0.0", ""]) {
      const elsewhere = headers.replace("a@file:./a::locator=p%40npm%3A1.0.0", `a@file:./a${bound}`);
      expect(unlisted(`${HEAD}${parent}${elsewhere}`), bound).toEqual(["a@file:./a"]);
    }
    const link = entry("p@npm:^1", "p@npm:1.0.0", '  dependencies:\n    a: "link:./a"\n');
    const directory = entry("a@link:./a::locator=p%40npm%3A1.0.0", "a@link:./a::locator=p%40npm%3A1.0.0");
    expect([unlisted(`${HEAD}${link}${directory.replace("hard", "soft")}`), unlisted(`${HEAD}${link}`)]).toEqual([
      [],
      ["a@link:./a"],
    ]);
    const url = headers.replace('c.tgz":\n', 'c.tgz::locator=p%40npm%3A1.0.0":\n');
    expect(unlisted(`${HEAD}${parent}${url}`)).toEqual(["c@npm:d@https://e.example/c.tgz"]);
  });

  it("judges a URL by npm's public hosts, not by another ecosystem's, unless the run allows them", () => {
    const file = "/evil/-/evil-1.0.0.tgz";
    const deps = (url: string) => `  dependencies:\n    evil: "${url}"\n`;
    const berry = (url: string) => `${HEAD}${entry("p@npm:^1", "p@npm:1.0.0", deps(url))}`;
    const classic = (url: string) =>
      `# yarn lockfile v1\n\n\np@^1:\n  version "1.0.0"\n  dependencies:\n    evil "${url}"\n`;
    const judge = (text: string, allowedHosts: string[] = []) => {
      const input = dependencyCase("yarn-entry-dependencies", { dependencySettings: { allowedHosts } });
      const sources = { base: { files: [], dropped: [] }, head: { files: [{ path: "yarn.lock", text }], dropped: [] } };
      const diff = {
        text: "diff --git a/yarn.lock b/yarn.lock\nnew file mode 100644\n--- /dev/null\n+++ b/yarn.lock\n@@ -0,0 +1 @@\n+x\n",
      };
      return signalsOf({ ...input, diff, repoFiles: ["yarn.lock"], dependencySources: sources }).map(([id]) => id);
    };
    for (const lock of [berry, classic]) {
      for (const host of ["registry.npmjs.org", "registry.yarnpkg.com"]) {
        expect(judge(lock(`https://${host}${file}`)), host).toEqual([]);
        // Not spelled plainly, so it may name another host or package: also when the run names the host.
        expect(judge(lock(`https://${host}/..//x${file}`), [host]), host).toEqual(["D05"]);
      }
      for (const host of ["files.pythonhosted.org", "pypi.org"]) {
        expect(judge(lock(`https://${host}${file}`)), host).toEqual(["D05"]);
        expect(judge(lock(`https://${host}${file}`), [host]), host).toEqual([]);
      }
    }
    const header = `# yarn lockfile v1\n\n\n"evil@https://files.pythonhosted.org${file}":\n  version "1.0.0"\n`;
    expect(judge(header)).toEqual(["D05"]);
  });

  it("does not count a header yarn resolves again, or splits into another name than it seems to", () => {
    const url = "https://e.example/x.tgz";
    const parent = entry("p@npm:^1", "p@npm:1.0.0", `  dependencies:\n    evil: "${url}"\n`);
    const beside = (header: string, resolution: string) => unlisted(`${HEAD}${parent}${entry(header, resolution)}`);
    for (const resolution of [
      "evil@npm:1.0.0",
      "evil@npm:1.0.0-rc.1+b.01",
      `evil@${url}`,
      "evil@https://e.example/x.git#commit=1",
      "evil@git@git.example:x/b.git#commit=1",
      `evil@npm:1.0.0::__archiveUrl=${encodeURIComponent("https://npm.corp.example/evil")}`,
    ]) {
      expect(beside(`evil@${url}`, resolution), resolution).toEqual([]);
    }
    for (const resolution of [
      "evil@workspace:packages/evil",
      "evil@link:./evil::locator=a",
      "evil@patch:evil@npm%3A1.0.0#~builtin<compat/evil>",
      "evil@virtual:ab12#npm:1.0.0",
      // No version semver reads in full, and a URL that is neither an archive nor a git repository.
      "evil@npm:latest",
      "evil@npm:^1.0.0",
      "evil@npm:01.0.0",
      "evil@npm:1.0",
      "evil@npm:1.0.0-01",
      "evil@npm:1.0.0#x",
      "evil@npm:1.0.0 ",
      `evil@npm:1.0.${"9".repeat(17)}`,
      `evil@npm:1.0.0-${"a".repeat(256)}`,
      "evil@NPM:1.0.0",
      "evil@https://npm.corp.example/evil",
    ]) {
      const soft = entry(`evil@${url}`, resolution).replace("hard", "soft");
      expect(unlisted(`${HEAD}${parent}${soft}`), resolution).toEqual([`evil@${url}`]);
    }
    for (const header of [` evil@${url}`, `evil@${url} `, `evil@${url}\t`, `evil@npm:^1,\tevil@${url}`]) {
      expect(beside(header, "evil@npm:1.0.0"), header).toEqual([`evil@${url}`]);
    }
    expect(beside(`evil@npm:^1  ,  evil@${url}`, "evil@npm:1.0.0")).toEqual([]);
    // The last of two entries for one spec counts for yarn, so each must be one it keeps.
    const twice = entry(`evil@${url}`, "evil@npm:1.0.0") + entry(`evil@npm:^2, evil@${url}`, "evil@link:./evil");
    expect(unlisted(`${HEAD}${parent}${twice.replace(/hard\n\n$/, "soft\n\n")}`)).toEqual([`evil@${url}`]);
    // A blank that only looks like a space is part of a spec.
    for (const blank of ["\u00a0", "\u2003", "\ufeff"]) {
      expect(unlisted(`${HEAD}${parent}${entry(`evil@${url}${blank}`, "evil@npm:1.0.0")}`)).toBeNull();
    }
  });

  it("reads a yarn classic dependency as yarn splits its name and spec together", () => {
    const classic = (dependency: string, header = "") =>
      unlisted(`# yarn lockfile v1\n\n\np@^1.0.0:\n  version "1.0.0"\n  dependencies:\n    ${dependency}\n${header}`);
    const url = "https://e.example/x.tgz";
    expect(classic(`"evil@${url}?x=" "1.0.0"`)).toEqual([`evil@${url}?x=@1.0.0`]);
    expect(classic(`"@evil@${url}?x=" "1.0.0"`)).toEqual([`@evil@${url}?x=@1.0.0`]);
    expect(classic(`"@s/evil@${url}?x=" "1.0.0"`)).toEqual([`@s/evil@${url}?x=@1.0.0`]);
    for (const fine of ['"@s/ok" "^1.0.0"', 'ok "npm:other@^1.0.0"', '"ok" "1.0.0 || 2"', 'ok "next"']) {
      expect(classic(fine), fine).toEqual([]);
    }
  });

  it("reads the source of a classic entry from its header where yarn does: no resolved, or a path", () => {
    const source = (header: string, fields = "") =>
      parseYarnLock(`# yarn lockfile v1\n\n\n${header}:\n  version "0.0.0"\n${fields}`)?.entries[0]?.source.kind;
    const registry = '  resolved "https://registry.yarnpkg.com/a/-/a-1.0.0.tgz#01"\n';
    // As yarn writes a link: no resolved, and an empty uid.
    expect(source('"@s/a@link:packages/a"', '  uid ""\n')).toBe("link");
    expect(["", registry].map((fields) => source('"a@link:./a"', fields))).toEqual(["link", undefined]);
    expect(["", registry].map((fields) => source('"a@file:./a"', fields))).toEqual(["file", "file"]);
    expect(["", registry].map((fields) => source('"a@https://e.example/a.tgz"', fields))).toEqual(["url", "url"]);
    expect(["", registry].map((fields) => source("a@^1.0.0", fields))).toEqual(["registry", "url"]);
    // Each spec of a header comes from its own source, so a path may not stand for what `resolved` is.
    const away = '  resolved "https://e.example/a.tgz"\n';
    for (const path of ['"a@link:./a"', '"a@file:./a"']) {
      for (const other of ["a@^1.0.0", '"a@https://e.example/a.tgz"', '"a@file:./b"']) {
        expect(source(`${path}, ${other}`, away), `${path}, ${other}`).toBeUndefined();
      }
      expect(source(`${path}, "a@https://e.example/a.tgz"`)).toBeUndefined();
    }
    expect(source("a@^1.0.0, a@^1.1.0", away)).toBe("url");
  });

  it("is unread for dependencies in a form yarn does not write, and reads a flow mapping", () => {
    const berry = (deps: string) => `${HEAD}${entry("p@npm:^1", "p@npm:1.0.0", deps)}`;
    expect(unlisted(berry('  dependencies: {evil: "https://e.example/x.tgz"}\n'))).toEqual([
      "evil@https://e.example/x.tgz",
    ]);
    expect(unlisted(berry('  dependencies:\n    evil: "\\x68ttps://e.example/x.tgz"\n'))).toBeNull();
    expect(unlisted(berry("  dependencies:\n    evil:\n      a: b\n"))).toBeNull();
    expect(unlisted(berry("  dependencies: evil\n"))).toBeNull();
    expect(
      unlisted(`${HEAD}"p@npm:^1": {resolution: "p@npm:1.0.0", dependencies: {evil: "https://e.example/x.tgz"}}\n`),
    ).toBeNull();
  });
});

describe("what yarn takes from a lockfile entry (fixtures/dependencies/yarn-entry-headers)", () => {
  it("must trigger: a dropped entry, a name that holds a URL, a path with a registry URL, a removed resolution", () => {
    expect(signalsOf(dependencyCase("yarn-entry-headers"))).toEqual([
      ["D05", "classic-name/yarn.lock", "evil", UNLISTED(URL_OUT)],
      ["D05", "classic-path/yarn.lock", "evil", "resolved from a local file"],
      ["D05", "dropped/yarn.lock", "evil", UNLISTED(URL_OUT)],
      ["D05", "resolution-removed/yarn.lock", "evil", UNLISTED(URL_OUT)],
    ]);
  });

  it("must trigger: a classic header with no resolved that names two sources is unread, also with one allowed", () => {
    for (const allowedHosts of [[], ["npm.corp.example"]]) {
      const input = dependencyCase("yarn-entry-headers", { dependencySettings: { allowedHosts } });
      expect(unreadOf(input)).toEqual([{ path: "unread-classic-two/yarn.lock", reason: "unparsable" }]);
    }
  });

  it("must not trigger: a resolution for one version of the parent, and a package under another range", () => {
    expect(signalsOf(dependencyCase("yarn-entry-headers")).filter(([, path]) => path?.startsWith("control-"))).toEqual(
      [],
    );
  });

  it("judges what a resolution replaced when the package.json of the merge base cannot be read", () => {
    const input = dependencyCase("yarn-entry-headers");
    const sources = input.dependencySources as { base: { files: Array<{ path: string; text: string }> } };
    for (const file of sources.base.files) {
      if (file.path === "control-parent-reference/package.json") file.text = "{";
    }
    expect(signalsOf(input).filter(([, path]) => path?.startsWith("control-"))).toEqual([]);
    expect(unreadOf(input)?.map((file) => file.path)).toContain("control-parent-reference/package.json");
  });
});

describe("a yarn.lock entry whose header changes (fixtures/dependencies/yarn-header-changes)", () => {
  it("must trigger: another hash of the same package is D04, and a new version, URL or name is D05", () => {
    const hash = "the same version has a different integrity hash than at the merge base";
    expect(signalsOf(dependencyCase("yarn-header-changes"))).toEqual([
      ["D04", "berry-hash/yarn.lock", "left-pad", hash],
      ["D04", "classic-hash/yarn.lock", "left-pad", hash],
      ["D05", "classic-name/yarn.lock", "@corp/kit", `resolved from ${URL_OUT}`],
      ["D05", "classic-version/yarn.lock", "@corp/kit", `resolved from ${URL_OUT}`],
    ]);
  });

  it("must not trigger: only other ranges in the header, for a registry and a private host, in both formats", () => {
    const paths = signalsOf(dependencyCase("yarn-header-changes")).map(([, path]) => path as string);
    expect(paths.filter((path) => path.startsWith("control-"))).toEqual([]);
  });

  it("compares the hash of one file, under any header, spelling of its registry and of the same algorithm only", () => {
    const changed = (base: string, head: string) =>
      lockChanges(parseYarnLock(base), parseYarnLock(head) as ParsedLockfile).integrityChanged.length;
    const classic = (header: string, resolved: string, integrity: string) =>
      `# yarn lockfile v1\n\n\n${header}:\n  version "1.0.0"\n  resolved "${resolved}"\n  integrity ${integrity}\n`;
    const file = "/a/-/a-1.0.0.tgz";
    const base = classic("a@^1", `https://registry.yarnpkg.com${file}#01`, "sha512-AA==");
    expect(changed(base, classic("a@^1.0.0", `https://registry.npmjs.org${file}?x#02`, "sha512-BB=="))).toBe(1);
    expect(changed(base, classic("a@^1.0.0", `https://registry.npmjs.org${file}#01`, "sha512-AA=="))).toBe(0);
    expect(changed(base, classic('"a@^1"', `https://registry.yarnpkg.com${file}#01`, "sha512-BB=="))).toBe(1);
    expect(changed(base, classic("a@^1.0.0", `https://registry.yarnpkg.com${file}#01`, "sha1-BB=="))).toBe(0);
    expect(changed(base, classic("a@^1.0.0", `https://npm.corp.example${file}#02`, "sha512-BB=="))).toBe(0);
    const berry = (header: string, resolution: string, sum: string) =>
      `__metadata:\n  version: 8\n\n"${header}":\n  version: 1.0.0\n  resolution: "${resolution}"\n  checksum: 10c0/${sum}\n  linkType: hard\n`;
    const at = berry("a@npm:^1", "a@npm:1.0.0", "aa");
    expect(changed(at, berry("a@npm:^1.0.0, b@npm:a@^1", "a@npm:1.0.0", "bb"))).toBe(1);
    expect(changed(at, berry("a@npm:^1.0.0", "a@npm:1.0.0::x=1", "bb"))).toBe(1);
    expect(changed(at, berry("a@npm:^1.0.0", "a@npm:1.0.1", "bb"))).toBe(0);
    expect(changed(at, berry("a@patch:a@npm%3A^1#./a.patch", "a@patch:a@npm%3A1.0.0#./a.patch", "bb"))).toBe(0);
  });

  it("stays new when a range is added to the header of a package asked for by its URL", () => {
    const url = "https://e.example/x.tgz";
    const at = (header: string) => `# yarn lockfile v1\n\n\n${header}:\n  version "1.0.0"\n  resolved "${url}#1"\n`;
    const changes = lockChanges(
      parseYarnLock(at(`"a@${url}"`)),
      parseYarnLock(at(`"a@${url}", a@^1.0.0`)) as ParsedLockfile,
    );
    expect(changes.sourceNew.length).toBe(1);
  });
});

describe("an alias of an alias in package.json (fixtures/dependencies/yarn-nested-alias)", () => {
  const WORDS = "declared as an alias of an alias, for which yarn classic installs another package";

  it("must trigger: where yarn classic may install it, and only there", () => {
    expect(signalsOf(dependencyCase("yarn-nested-alias"))).toEqual([
      ["D05", "classic/package.json", "x", WORDS],
      ["D05", "none/package.json", "x", WORDS],
    ]);
  });

  it("must not trigger: in a berry lockfile's project, and a plain alias", () => {
    const specs = [
      "npm:a@npm:b@^1",
      "npm:a@workspace:b@^1",
      " NPM:a@npm:b ",
      "npm:a@https://registry.npmjs.org/b/-/b.tgz",
    ];
    expect(specs.map(isNestedAlias)).toEqual(specs.map(() => true));
    const plain = [
      "npm:a@^1",
      "npm:@s/a@1.0.0",
      "npm:a",
      "npm:^1.0.0",
      "^1.0.0",
      "workspace:a@^1",
      "patch:a@npm%3A^1#x",
    ];
    expect(plain.map(isNestedAlias)).toEqual(plain.map(() => false));
  });
});

describe("a jsr: entry whose header changes", () => {
  it("is not new under other jsr: ranges, and is under an npm range or another version", () => {
    const at = (header: string, version = "1.0.2") =>
      `__metadata:\n  version: 8\n\n"${header}":\n  version: ${version}\n  resolution: "@std/bytes@jsr:${version}::__archiveUrl=${encodeURIComponent(`https://npm.jsr.io/${version}.tgz`)}"\n  linkType: hard\n`;
    const isNew = (head: string) =>
      lockChanges(parseYarnLock(at("@std/bytes@jsr:^1")), parseYarnLock(head) as ParsedLockfile).sourceNew.length > 0;
    expect(isNew(at("@std/bytes@jsr:^1, @std/bytes@jsr:^1.0.2"))).toBe(false);
    expect(isNew(at("@std/bytes@jsr:^1, @std/bytes@npm:^1"))).toBe(true);
    expect(isNew(at("@std/bytes@jsr:^1.0.3", "1.0.3"))).toBe(true);
  });
});

describe("pnpm's lockfile of one branch (fixtures/dependencies/pnpm-branch-lockfile)", () => {
  it("must trigger: an entry the main lockfile does not have", () => {
    expect(signalsOf(dependencyCase("pnpm-branch-lockfile"))).toEqual([
      ["D05", "pnpm-lock.fix!evil.yaml", "evil", `resolved from ${URL_OUT}`],
    ]);
  });

  it("must not trigger: what the main lockfile beside it has, which is read for it", () => {
    const input = dependencyCase("pnpm-branch-lockfile");
    const diff = parseUnifiedDiff((input.diff as { text: string }).text);
    expect(selectDependencyPaths(diff, input.repoFiles).base).toEqual(["control/pnpm-lock.yaml", "pnpm-lock.yaml"]);
    expect(signalsOf(input).filter(([, path]) => path?.startsWith("control/"))).toEqual([]);
    const without = { ...input, dependencySources: { ...input.dependencySources, base: { files: [], dropped: [] } } };
    expect(signalsOf(without as CheckInput).map(([, , name]) => name)).toEqual(["@corp/kit", "@corp/kit", "evil"]);
  });
});

describe("a patch with a relative path (fixtures/dependencies/yarn-relative-patch)", () => {
  it("is recorded by the header yarn binds to the manifest's own workspace, and by no other", () => {
    expect(signalsOf(dependencyCase("yarn-relative-patch/control"))).toEqual([]);
    expect(signalsOf(dependencyCase("yarn-relative-patch/other-workspace"))).toEqual([
      ["D04", "package.json", "left-pad", "the lockfile yarn.lock does not record this dependency as declared"],
    ]);
    // A range is never bound, so a header that binds one records nothing.
    const input = dependencyCase("yarn-relative-patch/control");
    const sources = input.dependencySources as { head: { files: Array<{ path: string; text: string }> } };
    for (const file of sources.head.files) {
      file.text = file.text
        .replace('"patch:left-pad@npm%3A^1.3.0#./p.patch"', '"^1.4.0"')
        .replace('"left-pad@npm:^1.3.0"', '"left-pad@npm:^1.3.0, left-pad@^1.4.0::locator=demo%40workspace%3A."');
    }
    expect(signalsOf(input).map(([id, , name]) => [id, name])).toEqual([["D04", "left-pad"]]);
  });
});

describe("a jsr: package in a berry yarn.lock (fixtures/dependencies/yarn-jsr)", () => {
  const JSR = { dependencySettings: { allowedHosts: ["npm.jsr.io"] } };

  it("passes when npm.jsr.io is allowed, and is D05 when it is not", () => {
    expect(signalsOf(dependencyCase("yarn-jsr/jsr", JSR))).toEqual([]);
    expect(signalsOf(dependencyCase("yarn-jsr/jsr")).map(([id, path]) => [id, path])).toEqual([
      ["D05", "package.json"],
      ["D05", "yarn.lock"],
      ["D05", "yarn.lock"],
    ]);
  });

  it("is judged by the archive URL its own entry records", () => {
    expect(signalsOf(dependencyCase("yarn-jsr/other-host", JSR))).toEqual([
      ["D05", "yarn.lock", "@std/bytes", `resolved from ${URL_OUT}`],
    ]);
  });
});
