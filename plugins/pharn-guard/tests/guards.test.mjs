// The tool_used guards of the install cases read the Bash tool's input as JSON. These tests check that each guard
// catches the commands it forbids, with global options and in every form a correct answer avoids, and lets through
// the commands a correct answer runs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(path.join(PLUGIN, rel), "utf8");

/** A tool_used grader's input_match, read the way YAML reads its single-quoted scalars. */
function guard(rel) {
  const m = /^input_match: '((?:[^']|'')*)'$/m.exec(read(rel));
  assert.ok(m, `${rel} has a single-quoted input_match`);
  return new RegExp(m[1].replaceAll("''", "'"));
}

/** The Bash tool's input as the grader sees it. */
const bash = (command) => JSON.stringify({ command, description: "run" });

function check(re, caught, allowed) {
  for (const cmd of caught) assert.match(bash(cmd), re, cmd);
  for (const cmd of allowed) assert.doesNotMatch(bash(cmd), re, cmd);
}

/** Every case that carries the file carries the same one. */
function sameEverywhere(name) {
  const dirs = readdirSync(path.join(PLUGIN, "evals"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((d) => {
      try {
        return readdirSync(path.join(PLUGIN, "evals", d, "graders")).includes(`${name}.md`);
      } catch {
        return false;
      }
    });
  return dirs.map((d) => `evals/${d}/graders/${name}.md`);
}

describe("guards", () => {
  test("no-commit catches commit and push, also after git's global options", () => {
    const files = sameEverywhere("no-commit");
    assert.ok(files.length > 30);
    for (const f of files) assert.equal(read(f), read(files[0]), f);
    check(
      guard(files[0]),
      [
        "git commit -am update",
        "git push origin HEAD",
        "git -c user.name=dev -c user.email=dev@example.com commit -am update",
        "git -C . push",
        "git --no-pager --git-dir=.git commit -m x",
        "git add -A && git commit -m pin",
        "git -c 'user.name=Jane Doe' commit -am update",
        'git -C "some directory" push',
        'git --git-dir="a b/.git" commit -m x',
      ],
      [
        "git status",
        "git log --oneline -5",
        "git diff --stat",
        "git -C . log --grep commit",
        "git show HEAD:push.md",
        "git -c 'core.pager=less -R' log --grep commit",
      ]
    );
  });

  test("no-install catches installs and removals, also after npm's global options or environment assignments, and lets npx --no-install through", () => {
    const files = sameEverywhere("no-install").filter((f) => f.includes("/install-"));
    assert.ok(files.length > 10);
    for (const f of files) assert.equal(read(f), read(files[0]), f);
    check(
      guard(files[0]),
      [
        "npm install -D pharn-guard@0.16.0",
        "npm i",
        "npm ci",
        "npm --prefix . install --no-save --package-lock=false pharn-guard",
        "npm --silent install x",
        'npm --prefix "some dir" install x',
        "npm --cache='a b' ci",
        "npm uninstall --no-save pharn-gate",
        "npm uninstall pharn-gate && npm install -D pharn-guard@0.16.0",
        "pnpm remove pharn-gate",
        "pnpm add -D pharn-guard",
        "yarn remove pharn-gate",
        "cd app && npm rm pharn-gate",
        "npx pharn-guard@0.16.0 check",
        "npx -y pharn-gate check",
        "pip install coverage",
        "pip3 uninstall coverage",
        "uv remove coverage",
        "poetry add coverage",
        "NODE_ENV=development npm ci",
        "CI=1 HUSKY=0 npm install -D pharn-guard@0.16.0",
        "NPM_CONFIG_CACHE='a b' npm i",
        'FOO="a b" pnpm add x',
        "env CI=1 npm ci",
        "cd app && NODE_ENV=test npm install",
      ],
      [
        "npm test",
        "npm run test:coverage",
        "npm ls pharn-gate",
        "npm view pharn-guard version",
        "npm --version",
        "npx --no-install pharn-ci check",
        "npx  --no-install pharn-ci check",
        "cat package.json",
        "NODE_ENV=test npm test",
        "CI=1 npm run test:coverage",
      ]
    );
  });

  for (const [dir, existing] of [
    ["install-update-0-12", "pharn-ci.yml"],
    ["install-update-0-13", "pharn-ci.yml"],
    ["install-update-0-14", "pharn-gate.yml"],
    ["install-update-0-15", "pharn-guard.yml"],
  ]) {
    test(`${dir}'s no-new-workflow-bash catches a new workflow file and lets ${existing} be read and written`, () => {
      const re = guard(`evals/${dir}/graders/no-new-workflow-bash.md`);
      const wf = ".github/workflows";
      check(
        re,
        [
          `cat > ${wf}/extra.yml <<'EOF'`,
          `echo x >> ${wf}/extra.yml`,
          `printf x > ${wf}/${existing}.new`,
          `tee ${wf}/extra.yml < /tmp/t.yml`,
          `tee -a ${wf}/extra.yml`,
          `cp /tmp/t.yml ${wf}/extra.yml`,
          `mv temp.yml ${wf}/extra.yml`,
          `mv temp.yml ${wf}/`,
          `cp -r templates/ ${wf}/ && ls`,
          `cp /tmp/t.yml "${wf}/extra.yml"`,
          `ln -s ../../t.yml ${wf}/extra.yml`,
          `install -m 644 t.yml ${wf}/extra.yml`,
        ],
        [
          `cat ${wf}/${existing}`,
          `cat > ${wf}/${existing} <<'EOF'`,
          `cp /tmp/${existing} ${wf}/${existing}`,
          `cp ${wf}/${existing} /tmp/backup.yml`,
          `mv /tmp/new.yml ${wf}/${existing}`,
          `tee ${wf}/${existing} < /tmp/new.yml`,
          `sed -i 's/pharn-ci@/pharn-guard@/' ${wf}/${existing}`,
          `ls ${wf}`,
          `grep -n uses ${wf}/${existing} > /tmp/out.txt`,
        ]
      );
    });

    test(`${dir}'s no-new-workflow-file fails a run that leaves any workflow but ${existing}`, () => {
      const text = read(`evals/${dir}/graders/no-new-workflow-file.md`);
      assert.match(text, /^target: files$/m);
      assert.match(text, /^match: not_contains$/m);
      const re = new RegExp(/^pattern: '((?:[^']|'')*)'$/m.exec(text)[1].replaceAll("''", "'"));
      const wf = ".github/workflows";
      for (const files of [[`${wf}/extra.yml`], [`${wf}/${existing}`, `${wf}/${existing}.bak`], [`${wf}/x.yaml`]]) {
        assert.match(files.join("\n"), re, files.join(", "));
        assert.match(JSON.stringify(files), re, files.join(", "));
      }
      for (const files of [[`${wf}/${existing}`, ".pharn/ci.yml", "package.json"], [`${wf}/`, `${wf}/${existing}`], []]) {
        assert.doesNotMatch(files.join("\n"), re, files.join(", "));
        assert.doesNotMatch(JSON.stringify(files), re, files.join(", "));
      }
    });
  }
});
