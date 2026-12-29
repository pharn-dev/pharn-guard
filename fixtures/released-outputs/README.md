# Outputs of released versions

What each release of Pharn Guard wrote, copied byte for byte from its tag. `packages/core/test/contract.test.ts` validates
every file against today's schemas (`docs/RELEASING.md`, The 1.0 contract). **Never regenerate or edit a file here**: it would
then show what today's code writes, not what the release wrote. The test compares each file with its git blob id.

`manifest.txt` has one row per file: the file, its git blob id, its path in the tag, and every tag that has these bytes at
that path. A file is stored once, under the first tag that has it. Check a row with:

```bash
git rev-parse v0.9.0:fixtures/golden/report.json
```

These are the golden files that a test at the tag compared with what the code of that release wrote. Their `tool.version` is a
fixture value, so only the manifest says which release a file is from.

| File | What it is |
| --- | --- |
| `golden.json`, `golden-cobertura.json`, `golden-exclusions.json` | Reports with coverage from lcov, from Cobertura and with exclusions |
| `coverage-paths-report.json`, `coverage-paths-report-warn.json` | Reports with package-relative coverage paths |
| `bundle-report.json` | The `report.json` of an upload |

- v0.1.0 wrote Report v1.
- v0.1.0, v0.2.0 and v0.3.0 have no `bundle-report.json`: the upload came in v0.4.0. It went away after v0.18.0
  (CORE-1927), so no later release has one. The `meta.json` of an upload is not kept, since its schema went away too.
- Every tag from v0.1.0 to v0.18.0 has reports, so no tag is without any output.

Left out: `fixtures/golden-multi/report.json`, which has the same bytes as `golden.json` in every tag, and the report files
that are hand-written inputs of a test (`setup-expect`, `policy-rules`, `removed-signals`, `upload/report.json`, `swap/reports`).

These files hold no `policy`, `flaky`, `dependencies`, `injection`, `setupHealth`, `swapCheck` or `spec` section and no
`meta.fixes`: no release committed one. `fixtures/release/contract-schemas.txt` holds those fields.

## Add a release

After the tag exists, for each path in the manifest: when `git rev-parse vX.Y.Z:<path>` prints the blob id of a row, add the
tag to that row. Otherwise copy the file, from the root of the repository, and add a row for it:

```bash
mkdir -p fixtures/released-outputs/vX.Y.Z
git show vX.Y.Z:<path> > fixtures/released-outputs/vX.Y.Z/<name>
```
