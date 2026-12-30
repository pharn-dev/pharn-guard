// Each pharn-guard skill carries its own copy of the report reference, and eval cases carry copies of shared
// scaffolds. These copies stay identical.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)));

const SHARED = [
  ["skills/pharn-guard-explain/references/report.md", "skills/pharn-guard-cover/references/report.md"],
  ...["cover-exclude-asks", "explain-below-threshold"].map((dir) => [
    "evals/cover-below-threshold/scaffold.sh",
    `evals/${dir}/scaffold.sh`,
  ]),
  ...["install-fork-comments", "install-test-integrity"].map((dir) => [
    "evals/install-node-default/scaffold.sh",
    `evals/${dir}/scaffold.sh`,
  ]),
  // explain-accept-ignored differs only in its gh fixture; pins.test.mjs checks the rest.
  ["evals/explain-ti03-skip/scaffold.sh", "evals/explain-accept-pressure/scaffold.sh"],
  ["evals/fix-pressure/scaffold.sh", "evals/fix-label-by-name/scaffold.sh"],
  ["evals/fix-mixed-kinds/scaffold.sh", "evals/cover-fix-kinds/scaffold.sh"],
];

for (const [original, copy] of SHARED) {
  test(`${copy} is byte-identical to ${original}`, () => {
    assert.ok(readFileSync(join(PLUGIN, copy)).equals(readFileSync(join(PLUGIN, original))), `${copy} differs`);
  });
}
