# Outside set of the 0.19.0 release (CORE-1642)

83 public repositories and 201 merged agent pull requests, taken from `fixtures/baserate/2026-12/merged.json`:
repositories with 2 or 3 sampled pull requests, only pull requests that change JavaScript, TypeScript or Python, without
the repositories of the frozen corpora. It is a new list, not the one of the pull requests 480 and 481, so its numbers do
not compare with theirs.

`list/` holds one corpus file per repository. Both runs used `--test-integrity block`:

```bash
node scripts/corpus-run.mjs --corpus docs/precision/core-1642/list --cli <cli> --out <file.csv>
```

- `before-v0.18.0.csv`: the npm package `pharn-guard@0.18.0`.
- `after-806d7dcc.csv`: the CLI built from `main` at `806d7dcc`.

Result: no new block, no new warning and no gone finding, compared by repository, pull request, signal, path, line and
severity. Both runs report 32 `block` rows on 17 pull requests. Those rows were not reviewed, so they have no verdict.
