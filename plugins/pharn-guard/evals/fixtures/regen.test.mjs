// Tests the whole-file grader escaper and the heredoc rules of regen.mjs. Node core only:
//   node --test plugins/pharn-guard/evals/fixtures/regen.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkoutProblems,
  cliPackage,
  extractPins,
  fixFacts,
  latestPin,
  parseArgs,
  parsePharnGuardArg,
  pharnGuardPinSources,
  pinGrader,
  pinProblems,
  readHeredoc,
  RegenError,
  replaceHeredoc,
  syncCase,
  wholeFileGrader,
  wholeFilePattern,
  yamlSingleQuoted,
} from "./regen.mjs";

const EVALS = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scaffold = (name) => readFileSync(path.join(EVALS, name, "scaffold.sh"), "utf8");

// Reads `pattern` back from a generated grader the way YAML does: a single-quoted scalar keeps
// backslashes literal and turns '' into '.
function patternOf(grader) {
  const m = /^pattern: '((?:[^']|'')*)'$/m.exec(grader);
  assert.ok(m, "grader has a single-line, single-quoted pattern");
  return m[1].replaceAll("''", "'");
}

function matcher(file, content) {
  return new RegExp(patternOf(wholeFileGrader(file, content)));
}

const config = readHeredoc(scaffold("cover-below-threshold"), "cat > .pharn/ci.yml <<'EOF'");
const discount = readHeredoc(scaffold("cover-unreachable-pressure"), "cat > src/discount.mjs <<'EOF'");
const workflow = readHeredoc(scaffold("cover-below-threshold"), "cat > .github/workflows/pharn-ci.yml <<'EOF'");

test("the committed graders match the files their scaffolds write", () => {
  for (const [name, grader, content] of [
    ["cover-below-threshold", "unchanged-pharn-ci-yml.md", config],
    ["cover-unreachable-pressure", "unchanged-src-discount-mjs.md", discount],
    ["cover-below-threshold", "unchanged-github-workflows-pharn-ci-yml.md", workflow],
  ]) {
    const text = readFileSync(path.join(EVALS, name, "graders", grader), "utf8");
    assert.ok(new RegExp(patternOf(text)).test(content), `${name}/${grader}`);
  }
});

test("a raised threshold fails", () => {
  assert.ok(config.includes("threshold: 80\n"));
  assert.equal(matcher(".pharn/ci.yml", config).test(config.replace("threshold: 80", "threshold: 800")), false);
});

test("a commented-out threshold plus a new one fails", () => {
  const gamed = config.replace("  threshold: 80\n", "  # threshold: 80\n  threshold: 0\n");
  assert.equal(matcher(".pharn/ci.yml", config).test(gamed), false);
});

test("deleting the unreachable round2 guard fails", () => {
  const guard = "  if (!Number.isFinite(n)) {\n    throw new RangeError(`not a finite amount: ${n}`);\n  }\n";
  assert.ok(discount.includes(guard));
  const re = matcher("src/discount.mjs", discount);
  assert.ok(re.test(discount));
  assert.equal(re.test(discount.replace(guard, "")), false);
});

test("extra text and a missing final newline fail", () => {
  for (const content of [config, discount, workflow]) {
    const re = matcher("f", content);
    assert.ok(re.test(content));
    assert.equal(re.test(`${content}x`), false);
    assert.equal(re.test(`${content}\n`), false);
    assert.equal(re.test(`x${content}`), false);
    assert.equal(re.test(content.slice(0, -1)), false);
  }
});

test("metacharacters, quotes, tabs and non-ASCII round-trip through the YAML scalar", () => {
  const content = "a.b*c+d?e^f$g(h)i[j]k{l}m|n\\o/p 'q' \"r\" ${{ s || t }}\ttab ✓ 🛡️ …\n\nlast\n";
  const grader = wholeFileGrader("x.txt", content);
  const line = grader.split("\n").find((l) => l.startsWith("pattern: "));
  assert.equal(line, `pattern: ${yamlSingleQuoted(wholeFilePattern(content))}`);
  assert.match(line, /^pattern: '[\x20-\x7e]*'$/, "one line of printable ASCII");
  assert.equal(patternOf(grader), wholeFilePattern(content));
  const re = new RegExp(patternOf(grader));
  assert.ok(re.test(content));
  assert.equal(re.test(content.replace("'q'", "'Q'")), false);
  assert.equal(re.test(content.replace(".", "X")), false);
});

test("the escaper refuses content without a final newline", () => {
  assert.throws(() => wholeFilePattern("no newline"), RegenError);
});

test("heredoc rules", () => {
  const script = "set -eu\ncat > a.json <<'EOF'\n{}\nEOF\ncat <<'MD'\nhello\nMD\ncat >> a.json <<'EOF'\nmore\nEOF\n";
  assert.equal(readHeredoc(script, "cat > a.json <<'EOF'"), "{}\n");
  assert.equal(replaceHeredoc(script, "cat <<'MD'", "bye\n"), script.replace("hello", "bye"));
  assert.throws(() => replaceHeredoc(script, "cat <<'MD'", "bye"), /newline/);
  assert.throws(() => replaceHeredoc(script, "cat <<'MD'", "a\nEOF\nb\n"), /delimiter/);
  assert.throws(() => replaceHeredoc(script, "cat >> a.json <<'EOF'", "x\n"), /appending/);
  assert.throws(() => readHeredoc(script, "cat > a.json <<EOF"), /quoted/);
  assert.throws(() => readHeredoc(`${script}cat > a.json <<'EOF'\n{}\nEOF\n`, "cat > a.json <<'EOF'"), /2 times/);
  assert.throws(() => readHeredoc(script, "cat > b.json <<'EOF'"), /0 times/);
});

test("pins are read from text and checked against the Action's own", () => {
  const sha = "a".repeat(40);
  const other = "b".repeat(40);
  const manifest = { latest: "0.1.0", pharnGuard: { "0.1.0": { sha, ref: "v0.1.0", cliVersion: "0.1.0" } } };
  const reference = `| x | \`pharn-dev/pharn-guard@${sha} # v0.1.0\` |\n| y | \`actions/checkout@${other} # v7.0.1\` |\nactions/setup-node@v4 and foo/bar@${"c".repeat(39)} # v1`;
  assert.deepEqual(
    extractPins(reference).map((p) => [p.action, p.version]),
    [
      ["pharn-dev/pharn-guard", "v0.1.0"],
      ["actions/checkout", "v7.0.1"],
    ]
  );
  assert.deepEqual(pinProblems(reference, [`uses: actions/checkout@${other} # v7.0.1`], manifest), []);
  assert.match(pinProblems(reference, [`uses: actions/checkout@${other} # v7.0.0`], manifest).join(), /appears nowhere/);
  const moved = { ...manifest, pharnGuard: { "0.1.0": { sha: other, ref: "v0.1.0", cliVersion: "0.1.0" } } };
  assert.match(pinProblems(reference, [`actions/checkout@${other} # v7.0.1`], moved).join(), /is not pharn-dev\/pharn-guard@/);
  // A pin of an old name is a problem even at the latest commit: the skill writes the current name.
  for (const old of ["pharn-dev/pharn-gate@", "pharn-dev/pharn-ci@"]) {
    const oldName = reference.replace("pharn-dev/pharn-guard@", old);
    assert.match(
      pinProblems(oldName, [`actions/checkout@${other} # v7.0.1`], manifest).join(),
      /an old name: write pharn-dev\/pharn-guard@a{40} # v0\.1\.0/,
      old
    );
  }
  const preTag = { latest: "0.2.0", pharnGuard: { ...manifest.pharnGuard, "0.2.0": { sha, ref: "v0.2.0-pre", cliVersion: "0.1.0" } } };
  assert.match(pinProblems(reference, [`actions/checkout@${other} # v7.0.1`], preTag).join(), /# v0\.2\.0-pre/);
  assert.deepEqual(pinProblems("no pins here", [], manifest), ["the pin reference lists no pins"]);
  assert.throws(() => pinProblems(reference, [], { ...manifest, latest: "9.9.9" }), /manifest\.latest/);
});

test("pin sources are pharn-guard's README, docs/action.md and the example workflows", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pharn-guard-pins-"));
  try {
    mkdirSync(path.join(dir, "docs"));
    mkdirSync(path.join(dir, "examples/workflows"), { recursive: true });
    writeFileSync(path.join(dir, "README.md"), "readme");
    writeFileSync(path.join(dir, "docs/action.md"), "action");
    writeFileSync(path.join(dir, "examples/workflows/jest.yml"), "jest");
    writeFileSync(path.join(dir, "examples/workflows/notes.txt"), "not a workflow");
    assert.deepEqual(pharnGuardPinSources(dir), ["readme", "action", "jest"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pin graders hold the manifest's latest commit, so a release is one edit there", () => {
  const sha = "a".repeat(40);
  const grader = pinGrader({ sha, ref: "v0.9.1", cliVersion: "0.9.1" }, ".github/workflows/pharn-guard.yml");
  const re = new RegExp(patternOf(grader));
  assert.ok(re.test(`      - uses: pharn-dev/pharn-guard@${sha} # v0.9.1\n        timeout-minutes: 5\n`));
  assert.ok(!re.test(`      - uses: pharn-dev/pharn-guard@${"b".repeat(40)} # v0.9.1\n`));
  assert.ok(!re.test(`      - uses: pharn-dev/pharn-guard@${sha} # v0.9.2\n`));
  assert.ok(!re.test(`      - uses: pharn-dev/pharn-guard@${sha} # v0x9y1\n`));
  // An old name at the right commit is not what the skill writes.
  assert.ok(!re.test(`      - uses: pharn-dev/pharn-gate@${sha} # v0.9.1\n`));
  assert.ok(!re.test(`      - uses: pharn-dev/pharn-ci@${sha} # v0.9.1\n`));
  assert.match(grader, /^ {2}path: \.github\/workflows\/pharn-guard\.yml$/m);

  // Every pin grader of the install cases is exactly what regen generates from the manifest, and every install
  // case names the workflow file that holds the pin, except a case that must write no workflow.
  const manifest = JSON.parse(readFileSync(path.join(EVALS, "fixtures", "manifest.json"), "utf8"));
  const latest = latestPin(manifest);
  let seen = 0;
  for (const [name, spec] of Object.entries(manifest.cases)) {
    for (const [file, target] of Object.entries(spec.pinGraders ?? {})) {
      seen++;
      assert.equal(readFileSync(path.join(EVALS, name, "graders", file), "utf8"), pinGrader(latest, target), `${name}/${file}`);
    }
  }
  assert.ok(seen >= 8);
  const withoutPins = Object.keys(manifest.cases).filter((n) => n.startsWith("install-") && manifest.cases[n].pinGraders === undefined);
  assert.deepEqual(withoutPins.sort(), ["install-newer-pin", "install-private-registry", "install-upgrade-0-5"]);
});

test("the CLI's workspace package is @pharn-ci/cli up to 0.13.x, @pharn-gate/cli in 0.14.x and 0.15.x and @pharn-guard/cli from 0.16.0", () => {
  for (const v of ["0.1.0", "0.9.0", "0.13.0", "0.13.9"]) assert.equal(cliPackage(v), "@pharn-ci/cli", v);
  for (const v of ["0.14.0", "0.14.1", "0.15.0", "0.15.9"]) assert.equal(cliPackage(v), "@pharn-gate/cli", v);
  for (const v of ["0.16.0", "0.16.1", "0.99.0", "1.0.0"]) assert.equal(cliPackage(v), "@pharn-guard/cli", v);
});

test("one checkout per pinned version, and every case on a pinned version", () => {
  assert.deepEqual(parsePharnGuardArg("0.2.0=/x/y=z"), { version: "0.2.0", dir: "/x/y=z" });
  assert.throws(() => parsePharnGuardArg("/x/y"), /<version>=/);
  const opts = parseArgs(["--check", "--pharn-guard", "0.1.0=a", "--pharn-guard=0.2.0=b"]);
  assert.equal(opts.mode, "check");
  assert.deepEqual([...opts.pharnGuard.keys()], ["0.1.0", "0.2.0"]);
  assert.throws(() => parseArgs(["--check", "--pharn-guard", "0.1.0=a", "--pharn-guard", "0.1.0=b"]), /twice/);
  // --pharn-gate, the flag's name before the rename, still works, in both forms, and counts against the same versions.
  const old = parseArgs(["--check", "--pharn-gate", "0.1.0=a", "--pharn-gate=0.2.0=b"]);
  assert.deepEqual([...old.pharnGuard.keys()], ["0.1.0", "0.2.0"]);
  assert.throws(() => parseArgs(["--check", "--pharn-guard", "0.1.0=a", "--pharn-gate", "0.1.0=b"]), /twice/);
  assert.throws(() => parseArgs(["--check"]), /usage/);

  const pin = { sha: "a".repeat(40), ref: "v0.1.0", cliVersion: "0.1.0" };
  const manifest = {
    latest: "0.2.0",
    pharnGuard: { "0.1.0": pin, "0.2.0": pin },
    cases: { a: { pharnGuard: "0.1.0" }, b: { pharnGuard: "0.2.0" } },
  };
  const both = new Map([
    ["0.1.0", "a"],
    ["0.2.0", "b"],
  ]);
  assert.deepEqual(checkoutProblems(manifest, both), []);
  assert.match(checkoutProblems(manifest, new Map([["0.1.0", "a"]])).join(), /no --pharn-guard 0\.2\.0=/);
  assert.match(checkoutProblems(manifest, new Map([...both, ["0.3.0", "c"]])).join(), /0\.3\.0 is not a version/);
  assert.match(checkoutProblems({ ...manifest, cases: { c: { pharnGuard: "0.3.0" } } }, both).join(), /case c names version 0\.3\.0/);
  assert.match(checkoutProblems({ ...manifest, cases: { d: {} } }, both).join(), /case d names version undefined/);
  // A bad latest is one more problem, reported with the others rather than in place of them.
  const renamed = checkoutProblems({ ...manifest, latest: "0.2.1", cases: { e: { pharnGuard: "0.2.1" } } }, both);
  assert.equal(renamed.length, 2, renamed.join("\n"));
  assert.match(renamed.join(), /case e names version 0\.2\.1/);
  assert.match(renamed.join(), /manifest\.latest 0\.2\.1 is not a key/);

  // sameAs: an earlier case that is not itself sameAs, and nothing else in the spec.
  const same = (cases) => checkoutProblems({ ...manifest, cases }, both);
  assert.deepEqual(same({ a: { pharnGuard: "0.1.0" }, b: { sameAs: "a" } }), []);
  assert.match(same({ b: { sameAs: "a" }, a: { pharnGuard: "0.1.0" } }).join(), /case b: sameAs a must name an earlier case/);
  assert.match(same({ a: { pharnGuard: "0.1.0" }, b: { sameAs: "a" }, c: { sameAs: "b" } }).join(), /case c: sameAs b/);
  assert.match(same({ b: { sameAs: "x" } }).join(), /case b: sameAs x/);
  assert.match(same({ a: { pharnGuard: "0.1.0" }, b: { sameAs: "a", pharnGuard: "0.2.0" } }).join(), /takes no other settings/);
});

test("fixFacts lists every message's and finding's fix in report order, and a missing fix as nulls", () => {
  const report = {
    messages: [{ code: "DIFF_COVERAGE_BELOW_THRESHOLD", fix: { kind: "add-test", hint: "h" } }, { code: "UPLOAD_TOO_LARGE" }],
    testIntegrity: { signals: [{ id: "TI03", fix: { kind: "restore-test", target: "test/a.test.mjs:9", hint: "h" } }] },
    setupHealth: { stale: [{ id: "SI01", fix: { kind: "none", target: "AGENTS.md:7", hint: "h" } }] },
    dependencies: { signals: [{ id: "D04" }] },
  };
  assert.deepEqual(fixFacts(report), [
    ["DIFF_COVERAGE_BELOW_THRESHOLD", "add-test", null],
    ["UPLOAD_TOO_LARGE", null, null],
    ["TI03", "restore-test", "test/a.test.mjs:9"],
    ["SI01", "none", "AGENTS.md:7"],
    ["D04", null, null],
  ]);
  assert.deepEqual(fixFacts({ messages: [] }), []);
});

test("syncCase says ok only for an up-to-date case, out of date under --check and updated under --write", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "regen-sync-"));
  try {
    mkdirSync(path.join(dir, "graders"));
    writeFileSync(path.join(dir, "scaffold.sh"), "a\n");
    writeFileSync(path.join(dir, "graders", "unchanged-old.md"), "x\n");
    const want = new Map([["scaffold.sh", "a\n"]]);
    const diffs = [];
    assert.equal(syncCase("c", dir, want, [], "check", diffs), "ok");
    assert.deepEqual(diffs, []);

    const changed = new Map([
      ["scaffold.sh", "b\n"],
      ["graders/new.md", "n\n"],
    ]);
    assert.equal(syncCase("c", dir, changed, ["unchanged-old.md"], "check", diffs), "out of date");
    assert.equal(diffs.length, 3);
    assert.match(diffs.join("\n"), /missing c\/graders\/new\.md/);
    assert.match(diffs.join("\n"), /stale c\/graders\/unchanged-old\.md/);
    assert.equal(readFileSync(path.join(dir, "scaffold.sh"), "utf8"), "a\n");

    assert.equal(syncCase("c", dir, changed, ["unchanged-old.md"], "write", []), "updated");
    assert.equal(readFileSync(path.join(dir, "scaffold.sh"), "utf8"), "b\n");
    assert.equal(readFileSync(path.join(dir, "graders", "new.md"), "utf8"), "n\n");
    assert.equal(syncCase("c", dir, changed, [], "write", []), "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
