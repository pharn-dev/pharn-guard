# Task contract fixtures (CORE-473)

- `valid/`, `invalid/`: documents for `schema/task-contract.v1.json` and the reader (`packages/core/src/spec/parse.ts`).
- `descriptions/`: pull request descriptions. The folder names what the reader makes of them: `used`, `none` (no block), or
  the reason the block is refused. `not-visible` holds text above a block that folds it, hides it, or leaves that unclear on
  GitHub, and `nested` a block that stands in a list or a quote. Several of them were rendered with GitHub's own Markdown API on 2026-12-21.

Invisible characters, CR line endings and caps are built in the tests, not kept here.
