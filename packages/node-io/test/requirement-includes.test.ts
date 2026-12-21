import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAX_INCLUDE_DEPTH, parseUnifiedDiff, type TestSources } from "@pharn-guard/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dependencyCase, run } from "../../core/test/dependencies-helpers.js";
import { gatherSources, runGit, runGitBatch, runRevisions } from "../src/index.js";

// The files requirements files include (`-r deps.in`) are read from real repositories: committed objects only, links
// followed by name in the committed tree and never outside it, under bounds that fail the check.

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "pharn-guard-includes-")));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

type Files = Record<string, string | Buffer | { link: string }>;

interface Failures {
  failRead?: (input: string) => boolean;
  failTree?: boolean;
  sizes?: Record<string, number>;
}

function newRepo() {
  const dir = mkdtempSync(join(root, "repo-"));
  const git = (args: string[], input?: Buffer) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", input }).trim();
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["config", "commit.gpgsign", "false"]);
  return { dir, git };
}

/** What the check gathers and says for a change from `base` to `head` (each side whole), with every batch call's input. */
async function changed(base: Files, head: Files, failures: Failures = {}) {
  const { dir, git } = newRepo();
  const commit = (files: Files) => {
    for (const name of readdirSync(dir)) if (name !== ".git") rmSync(join(dir, name), { recursive: true, force: true });
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      if (typeof content === "string" || Buffer.isBuffer(content)) writeFileSync(join(dir, path), content);
      else symlinkSync(content.link, join(dir, path));
    }
    git(["add", "-A"]);
    git(["commit", "-q", "--allow-empty", "-m", "c"]);
    return git(["rev-parse", "HEAD"]);
  };
  const from = commit(base);
  commit(head);
  // What is in the working tree and not committed is never read.
  for (const path of Object.keys(head)) if (path.endsWith(".in")) rmSync(join(dir, path), { force: true });
  return judged(dir, from, failures);
}

/** The same for sides written as git objects: a path and a link target can then have bytes that are no UTF-8. */
async function changedObjects(base: GitEntry[], head: GitEntry[]) {
  const { dir, git } = newRepo();
  const commit = (entries: GitEntry[]) => {
    git(["read-tree", "--empty"]);
    const lines = entries.map(([mode, path, content]) => {
      const oid = mode === "160000" ? content.toString() : git(["hash-object", "-w", "--stdin"], Buffer.from(content));
      return Buffer.concat([Buffer.from(`${mode} ${oid}\t`), Buffer.from(path), Buffer.from([0])]);
    });
    git(["update-index", "-z", "--index-info"], Buffer.concat(lines));
    git(["commit", "-q", "-m", "c"]);
    return git(["rev-parse", "HEAD"]);
  };
  const from = commit(base);
  commit(head);
  return judged(dir, from);
}
type GitEntry = [mode: "100644" | "120000" | "160000", path: string | Buffer, content: string | Buffer];

async function judged(
  dir: string,
  from: string,
  { failRead = () => false, failTree = false, sizes = {} }: Failures = {},
) {
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  const inputs: string[] = [];
  const deps = {
    git: (args: string[]) =>
      failTree && args[0] === "ls-tree" ? Promise.reject(new Error("git failed")) : runGit(dir, args),
    gitBatch: async (args: string[], input: string) => {
      if (args[1] === "--batch-check") inputs.push(input);
      if (failRead(input)) throw new Error("git failed");
      const out = await runGitBatch(dir, args, input);
      if (args[1] !== "--batch-check") return out;
      // A size git did not report, for the caps, so no test has to commit a file of 32 MiB.
      const asked = input.split("\n");
      const lines = Buffer.from(out).toString("utf8").split("\n");
      const resized = lines.map((line, i) => {
        const size = sizes[asked[i]?.slice((asked[i] as string).indexOf(":") + 1) ?? ""];
        return size === undefined ? line : line.replace(/\d+$/, String(size));
      });
      return Buffer.from(resized.join("\n"));
    },
  };
  const parsed = parseUnifiedDiff(sh("diff", "--no-ext-diff", "--no-color", "-M", from, "HEAD"));
  const repoFiles = sh("ls-files", "-z").split("\0").filter(Boolean);
  const gathered = await gatherSources(deps, {
    diff: { parsed },
    revisions: runRevisions(deps, from),
    checkout: "head",
    repoFiles,
    testIntegrityMode: { input: "off" },
    dependencySettings: undefined,
    policy: undefined,
    log: () => {},
    warn: () => {},
  });
  const sources = gathered.dependencySources as TestSources;
  const input = { ...dependencyCase("requirements-includes/changed"), diff: { parsed }, repoFiles };
  const report = run({ ...input, dependencySources: sources });
  const side = (of: "base" | "head") => {
    const got = sources[of];
    return "unavailable" in got ? null : { read: got.files.map((f) => f.path), dropped: got.dropped };
  };
  return {
    base: side("base"),
    head: side("head"),
    asked: inputs
      .join("")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.slice(line.indexOf(":") + 1)),
    calls: inputs.length,
    found: (report.dependencies?.signals ?? []).map((s) => [s.path, s.line, s.id]),
    unread: report.dependencies?.unread,
    verdict: report.verdict,
  };
}
const EVIL = "evil @ git+https://h.example/x\n";

describe("the files requirements files include", { timeout: 60_000 }, () => {
  it("are read from the commits when the change touches only one of them, at both sides", async () => {
    const base = {
      "app/requirements.txt": "-r ../deps.in\n",
      "deps.in": "-r more/a.in\nidna==3.7\n",
      "more/a.in": "x==1\n",
    };
    const got = await changed(
      { ...base, "notes.md": "a\n" },
      { ...base, "more/a.in": `x==1\n${EVIL}`, "notes.md": "b\n" },
    );
    expect(got.found).toEqual([["more/a.in", 2, "D05"]]);
    expect(got.head?.read).toEqual(["app/requirements.txt", "deps.in", "more/a.in"]);
    expect(got.base?.read).toEqual(["more/a.in"]);
    expect(got.verdict).toBe("fail");
  });

  it("cause no read of a file no requirements file includes, and none at all where there is no requirements file", async () => {
    const base = { "requirements.txt": "idna==3.7\n", "deps.in": "x==1\n", "package.json": "{}\n" };
    const other = await changed(base, { ...base, "deps.in": EVIL });
    expect(other.found).toEqual([]);
    expect(other.asked).toEqual(["requirements.txt"]);
    const manifest = await changed(base, { ...base, "package.json": '{"name":"a"}\n' });
    // An include can name a manifest too, so the requirements files are read to see what they include.
    expect(manifest.asked).toEqual(["package.json", "package.json", "requirements.txt"]);
    const none = await changed({ "a.py": "a\n" }, { "a.py": "b\n" });
    expect(none.calls).toBe(0);
  });

  it("end at a cycle, and at a file that is not there", async () => {
    const base = { "requirements.txt": "-r a.in\n-r gone.in\n", "a.in": "-r b.in\n", "b.in": "-r a.in\n-r b.in\n" };
    const got = await changed(base, { ...base, "b.in": `-r a.in\n-r b.in\n${EVIL}` });
    expect(got.found).toEqual([["b.in", 3, "D05"]]);
    expect(got.unread).toBeUndefined();
  });

  // A link changes where a path leads, also where the include itself does not change. Each case has its base state.
  const inc = "requirements.txt";
  const x = "x==1\n";
  const linked: Array<[string, Files, Files, string]> = [
    [
      "a `..` after a new link",
      { [inc]: x, "deps.in": x, "sub/dir/a": "a\n" },
      { [inc]: "-r l/../deps.in\n", "deps.in": x, "sub/dir/a": "a\n", l: { link: "sub/dir" }, "sub/deps.in": EVIL },
      "sub/deps.in",
    ],
    [
      "a `..` after an old link",
      { [inc]: "-r l/../deps.in\n", "deps.in": x, "sub/dir/a": "a\n", l: { link: "sub/dir" }, "sub/deps.in": x },
      { [inc]: "-r l/../deps.in\n", "deps.in": x, "sub/dir/a": "a\n", l: { link: "sub/dir" }, "sub/deps.in": EVIL },
      "sub/deps.in",
    ],
    [
      "a directory that becomes a link",
      { [inc]: "-r nested/a.in\n", "nested/a.in": x },
      { [inc]: "-r nested/a.in\n", nested: { link: "other" }, "other/a.in": EVIL },
      "other/a.in",
    ],
    [
      "a link for an include that led nowhere",
      { [inc]: "-r gen/a.in\n" },
      { [inc]: "-r gen/a.in\n", gen: { link: "other" }, "other/a.in": EVIL },
      "other/a.in",
    ],
    [
      "a link to another directory than before",
      { [inc]: "-r l/a.in\n", l: { link: "one" }, "one/a.in": x, "two/a.in": EVIL },
      { [inc]: "-r l/a.in\n", l: { link: "two" }, "one/a.in": x, "two/a.in": EVIL },
      "two/a.in",
    ],
    [
      "an included file that becomes a link",
      { [inc]: "-r a.in\n", "a.in": x },
      { [inc]: "-r a.in\n", "a.in": { link: "b.cfg" }, "b.cfg": EVIL },
      "b.cfg",
    ],
    [
      "an old link to a file that changes",
      { [inc]: "-r l.in\n", "l.in": { link: "b.cfg" }, "b.cfg": x },
      { [inc]: "-r l.in\n", "l.in": { link: "b.cfg" }, "b.cfg": EVIL },
      "b.cfg",
    ],
    [
      "an old requirements file that is a link",
      { [inc]: { link: "b.cfg" }, "b.cfg": x },
      { [inc]: { link: "b.cfg" }, "b.cfg": EVIL },
      "b.cfg",
    ],
    [
      "a requirements file linked through a link",
      { "requirements/a.txt": x, "requirements/b.txt": x },
      {
        "requirements/a.txt": { link: "l/../b.txt" },
        "requirements/l": { link: "../sub/d" },
        "sub/d/a": "a\n",
        "sub/b.txt": EVIL,
        "requirements/b.txt": x,
      },
      "sub/b.txt",
    ],
    [
      "what a linked requirements file includes, from where the link is",
      { "app/a": "a\n", [inc]: "-r deps.in\n", "deps.in": x },
      {
        "app/requirements.txt": { link: "../requirements.txt" },
        [inc]: "-r deps.in\n",
        "deps.in": x,
        "app/deps.in": EVIL,
      },
      "app/deps.in",
    ],
  ];
  it.each(linked)("are found through a link: %s", async (_, base, head, path) => {
    const got = await changed(base, head);
    expect(got.found).toEqual([[path, 1, "D05"]]);
    expect(got.unread).toBeUndefined();
    expect((await changed(head, { ...head, "notes.md": "a\n" })).found).toEqual([]);
  });

  it("are read and judged when they have the name of another manifest, also when only they changed", async () => {
    const name = "conf/pyproject.toml";
    const base = { [inc]: `-r ${name}\n`, [name]: "# note\n", "docs/pyproject.toml": "# note\n" };
    const text = '# note\n--editable="git+https://h.example/x.git#egg=evil"\n';
    const got = await changed(base, { ...base, [name]: text, "docs/pyproject.toml": text });
    expect(got.found).toEqual([[name, 2, "D05"]]);
    expect(got.unread).toBeUndefined();
  });

  it("are not asked for outside the repository, and a link or an include that newly leads there is D05", async () => {
    const base = { [inc]: "-r nested/a.in\n-r /etc/kept\n", "nested/a.in": x };
    const got = await changed(base, {
      [inc]: "-r nested/a.in\n-r /etc/kept\n-r ../outside.in\n",
      nested: { link: "../elsewhere" },
      loop: { link: "loop" },
      "dev/requirements.txt": "-r ../loop/a.in\n",
    });
    expect(got.found).toEqual([
      [inc, 1, "D05"],
      [inc, 3, "D05"],
    ]);
    // A link to itself leads nowhere for certain only to a system, not to a search with a bound.
    expect(got.unread).toEqual([{ path: "dev/requirements.txt", reason: "unsafe-path" }]);
    expect(got.asked.filter((path) => path.startsWith("/") || path.includes(".."))).toEqual([]);
  });

  it("are found through the last links of a chain that is too long from its first one", async () => {
    const name = (i: number) => `l${String(i).padStart(2, "0")}`;
    const links = Object.fromEntries(
      Array.from({ length: 45 }, (_, i) => [name(i + 1), { link: i === 44 ? "real" : name(i + 2) }]),
    );
    for (const [path, suffix] of [
      ["real", ""],
      ["real/a.in", "/a.in"],
    ] as const) {
      const base = { [inc]: x, "a/requirements.txt": `-r ../l01${suffix}\n`, ...links, [path]: x };
      const got = await changed(base, { ...base, [inc]: `${x}-r l40${suffix}\n`, [path]: EVIL });
      expect(got.found, path).toEqual([[path, 1, "D05"]]);
      // The long way fails the check, whatever the change touches.
      expect(got.unread, path).toHaveLength(1);
      if (suffix !== "") continue;
      expect(await changed(base, { ...base, "notes.md": "a\n" })).toMatchObject({ found: [], verdict: "fail" });
    }
  });

  it("are followed by the bytes of a link's target as git lists them, and fail the check where those are no UTF-8", async () => {
    const at = (directory: Buffer | string, include: Buffer | string, last: string): GitEntry[] => [
      ["100644", inc, Buffer.concat([Buffer.from("-r "), Buffer.from(include), Buffer.from("/a.in\n")])],
      ["120000", "l", directory],
      ["100644", Buffer.concat([Buffer.from(directory), Buffer.from("/a.in")]), last],
    ];
    const found = await changedObjects(at("caf\u00e9", "l", x), at("caf\u00e9", "l", EVIL));
    expect(found).toMatchObject({ found: [["caf\u00e9/a.in", 1, "D05"]], unread: undefined });
    const unknown = [
      [0x73, 0xff],
      [0xc3, 0xa9, 0xff],
      [0xff, 0xfe, 0x73],
      [0xfe, 0xff, 0x73, 0x73],
      [0xe2, 0x82, 0x73],
    ].map((units) => Buffer.from(units));
    for (const bytes of unknown) {
      // By the link, and once by the bytes themselves.
      for (const include of bytes === unknown[0] ? ["l", bytes] : ["l"]) {
        const got = await changedObjects(at(bytes, include, x), at(bytes, include, EVIL));
        expect(
          got.unread?.map(({ path }) => path),
          bytes.toString("hex"),
        ).toEqual([inc]);
        expect(got.verdict).toBe("fail");
      }
    }
  });

  it("are D05 in a submodule when the include is new, and not when the submodule moves to another commit", async () => {
    const at = (commit: string, text: string): GitEntry[] => [
      ["160000", "vendor", commit.repeat(40)],
      ["100644", inc, text],
    ];
    const include = `${x}-r vendor/a.in\n`;
    expect(await changedObjects(at("1", x), at("1", include))).toMatchObject({
      found: [[inc, 2, "D05"]],
      unread: undefined,
    });
    expect(await changedObjects(at("1", include), at("2", include))).toMatchObject({ found: [], unread: undefined });
  });

  const nest = { [inc]: "-r deps.in\n", "deps.in": "-r more.in\n", "more.in": x };
  const evil = { ...nest, "more.in": `${x}${EVIL}` };

  it("fail the check past the depth, also where the change did not touch the file that is too deep", async () => {
    const chain = (last: string) =>
      Object.fromEntries(
        Array.from({ length: MAX_INCLUDE_DEPTH + 2 }, (_, i) => [
          `d${i}.in`,
          `-r ${i === MAX_INCLUDE_DEPTH + 1 ? last : `d${i + 1}.in`}\n`,
        ]),
      );
    const old = { [inc]: "-r d0.in\n", ...chain("more.in"), "more.in": x };
    const deep = { path: `d${MAX_INCLUDE_DEPTH}.in`, reason: "over-file-cap" };
    expect(await changed(old, { ...old, "more.in": EVIL })).toMatchObject({ unread: [deep], verdict: "fail" });
    // The same files put above an old include by the change.
    const pushed = await changed(nest, { ...evil, [inc]: "-r d0.in\n", ...chain("deps.in") });
    expect(pushed).toMatchObject({ unread: [deep], verdict: "fail" });
  });

  it("fail the check past the caps, also where the file left out is an old one", async () => {
    const many = Array.from({ length: 100 }, (_, i) => `a${String(i).padStart(3, "0")}.in`);
    const files = Object.fromEntries(many.map((path) => [path, "\n"]));
    const lines = many.map((path) => `-r ${path}\n`).join("");
    const wide = await changed(nest, { ...evil, ...files, [inc]: `${lines}-r deps.in\n` });
    expect(wide.found).toEqual([["more.in", 2, "D05"]]);
    const filled = { ...evil, [inc]: "-r a.in\n-r deps.in\n", "a.in": "# a\n" };
    const full = await changed(nest, filled, { sizes: { "a.in": 33_554_432 } });
    expect(full).toMatchObject({ unread: [{ path: "deps.in", reason: "over-total-cap" }], verdict: "fail" });
  });

  it("are read in UTF-16, also when an old file in between is", async () => {
    const utf16 = (text: string) => Buffer.from(`\ufeff${text}`, "utf16le");
    const base = { [inc]: "-r a.in\n", "a.in": utf16("-r more.in\n"), "more.in": x };
    expect((await changed(base, { ...base, "more.in": EVIL })).found).toEqual([["more.in", 1, "D05"]]);
    expect((await changed(base, { ...base, "a.in": utf16(EVIL) })).found).toEqual([["a.in", 1, "D05"]]);
    const root = { [inc]: utf16("-r more.in\n"), "more.in": x };
    expect((await changed(root, { ...root, "more.in": EVIL })).found).toEqual([["more.in", 1, "D05"]]);
  });

  it("fail the check when git cannot read them, or the requirements files that may include them", async () => {
    const included = await changed(nest, evil, { failRead: (input) => input.includes("deps.in") });
    expect(included).toMatchObject({ unread: [{ path: "deps.in", reason: "missing" }], verdict: "fail" });
    const roots = await changed(nest, evil, { failRead: (input) => input.includes(":requirements.txt") });
    expect(roots).toMatchObject({ unread: [{ path: inc, reason: "missing" }], verdict: "fail" });
    // Without the modes of the files, the target of a link would be read as the text of a file.
    const tree = await changed(nest, evil, { failTree: true });
    expect(tree).toMatchObject({ unread: [{ path: inc, reason: "missing" }], verdict: "fail" });
    const none = await changed({ [inc]: x }, { [inc]: `${x}y==1\n` }, { failTree: true });
    expect(none.unread).toBeUndefined();
  });

  it("fail the check with a line that is no requirement, when the change touches or newly includes the file", async () => {
    const keys = `TOKEN=abc\nz==1\n`;
    const unread = [{ path: "deps.in", reason: "unparsable" }];
    const old = { [inc]: x, "deps.in": keys };
    expect(await changed(old, { ...old, [inc]: "-r deps.in\n" })).toMatchObject({ unread, verdict: "fail" });
    const list = { [inc]: "-r deps.in\n", "deps.in": x };
    expect(await changed(list, { ...list, "deps.in": `${x}${keys}` })).toMatchObject({ unread, verdict: "fail" });
    // An old file of keys is not held against a change of another file.
    const kept = { [inc]: "-r deps.in\n", "deps.in": keys };
    expect((await changed(kept, { ...kept, "notes.md": "a\n" })).unread).toBeUndefined();
  });
});

describe("the lists a pyproject.toml has setuptools read", { timeout: 60_000 }, () => {
  const project = (table: string) =>
    `[project]\nname = "x"\ndynamic = ["dependencies"]\n\n[tool.setuptools.dynamic]\n${table}`;

  it("are judged when the change touches only the list, in every form of the table", async () => {
    for (const table of [
      'dependencies = {file = ["deps.in"]}\n',
      'dependencies = {file = "deps.in"}\n',
      'optional-dependencies.dev = {file = ["deps.in"]}\n',
      '[tool.setuptools.dynamic.optional-dependencies]\ndev = {file = ["other.in", "./deps.in"]}\n',
    ]) {
      const base = { "app/pyproject.toml": project(table), "app/deps.in": "idna==3.7\n" };
      const got = await changed(base, { ...base, "app/deps.in": `idna==3.7\n${EVIL}` });
      expect(got.found, table).toEqual([["app/deps.in", 2, "D05"]]);
      expect(got.unread, table).toBeUndefined();
    }
  });

  it("are judged whole when the change adds the table, and by what they include", async () => {
    const files = { "deps.in": "-r more.in\n", "more.in": EVIL };
    const without = { ...files, "pyproject.toml": '[project]\nname = "x"\n' };
    const withTable = { ...files, "pyproject.toml": project('dependencies = {file = ["deps.in"]}\n') };
    expect((await changed(without, withTable)).found).toEqual([["more.in", 1, "D05"]]);
    expect((await changed(withTable, { ...withTable, "notes.md": "x\n" })).found).toEqual([]);
  });

  it("must not trigger: no such table, another tool's, and an untouched file that is no TOML or no text", async () => {
    const evil = (text: string | Buffer) => {
      const base = { "pyproject.toml": text, "deps.in": "idna==3.7\n" };
      return changed(base, { ...base, "deps.in": EVIL });
    };
    for (const text of [
      '[build-system]\nrequires = ["setuptools"]\n',
      '[tool.other.dynamic]\ndependencies = {file = ["deps.in"]}\n# setuptools\n',
      project('version = {file = ["deps.in"]}\n'),
      project('dependencies = {attr = "deps.in"}\n'),
      "not = = toml\n",
      Buffer.from([0, 1, 2]),
    ]) {
      const got = await evil(text);
      expect([got.found, got.unread], text.toString()).toEqual([[], undefined]);
    }
    // An untouched one that is no TOML builds nothing, so setuptools reads no list from it: a template passes.
    const broken = await evil("[tool.setuptools.dynamic\n");
    expect([broken.found, broken.unread]).toEqual([[], undefined]);
    const touched = await changed(
      { "deps.in": "x\n" },
      { "deps.in": "x\n", "pyproject.toml": "[tool.setuptools.dynamic\n" },
    );
    expect(touched.unread).toEqual([{ path: "pyproject.toml", reason: "unparsable" }]);
  });
});

describe("a requirements file in an encoding that can hide an include", { timeout: 60_000 }, () => {
  const judge = async (text: string | Buffer) => {
    const base = { "requirements.txt": text, "deps.in": "idna==3.7\n" };
    const got = await changed(base, { ...base, "deps.in": EVIL });
    return [got.found, got.unread];
  };
  const unread = [[], [{ path: "requirements.txt", reason: "unparsable" }]];

  it("is named also when the change does not touch it", async () => {
    expect(await judge("# coding: utf-7\n+AC0-r deps.in\n")).toEqual(unread);
    expect(await judge("\n# -*- coding: Unicode_Escape -*-\n\\x2dr deps.in\n")).toEqual(unread);
  });

  it("is read as it is when the encoding keeps ASCII, or is none, or comes after a byte order mark", async () => {
    const judged = [[["deps.in", 1, "D05"]], undefined];
    for (const coding of ["latin-1", "cp1252", "shift_jis", "gbk", "euc-jp", "utf-8", "v2-7", "pair-coding: Ann"]) {
      expect(await judge(`# coding: ${coding}\n-r deps.in\n`), coding).toEqual(judged);
    }
    expect(await judge(Buffer.from("# coding: latin-1\n# caf\u00e9\n-r deps.in\n", "latin1"))).toEqual(judged);
    expect(await judge("\ufeff# coding: utf-7\n-r deps.in\n")).toEqual(judged);
  });
});

describe("what the second review found in pyproject.toml", { timeout: 60_000 }, () => {
  it("does not fail a change elsewhere for an untouched template that is no TOML", async () => {
    const template = '[build-system]\nrequires = ["setuptools>=61"]\n[project]\ndynamic = ["version"]\n{% if x %}\n';
    const base = { "{{cookiecutter.slug}}/pyproject.toml": template, "src/a.py": "a = 1\n" };
    const got = await changed(base, { ...base, "src/a.py": "a = 2\n" });
    expect([got.found, got.unread]).toEqual([[], undefined]);
  });

  it("reads the table when its keys spell a letter with an escape", async () => {
    const text =
      '[project]\nname = "x"\n"dyn\\u0061mic" = ["dependencies"]\n\n[tool."set\\u0075ptools"."dyn\\u0061mic"]\ndependencies = {file = ["deps.in"]}\n';
    const base = { "pyproject.toml": text, "deps.in": "idna==3.7\n" };
    expect((await changed(base, { ...base, "deps.in": EVIL })).found).toEqual([["deps.in", 1, "D05"]]);
  });

  it("fails a touched file whose key may spell a letter with the \\x escape of TOML 1.1", async () => {
    const text =
      '[project]\nname = "x"\n\n[tool."set\\x75ptools"."dyn\\x61mic"]\ndependencies = {file = ["deps.in"]}\n';
    const got = await changed({ "deps.in": "idna==3.7\n" }, { "pyproject.toml": text, "deps.in": EVIL });
    expect(got.unread).toEqual([{ path: "pyproject.toml", reason: "unparsable" }]);
  });
});
