# Task contract fixtures (CORE-473)

- `valid/`, `invalid/`: documents for `schema/task-contract.v1.json` and the reader (`packages/core/src/spec/parse.ts`).
- `descriptions/`: pull request descriptions. The folder names what the reader makes of them: `used`, `none` (no block), or
  the reason the block is refused. `not-visible` holds text above a block that folds it, hides it, or leaves that unclear on
  GitHub, and `nested` a block that stands in a list or a quote. Several of them were rendered with GitHub's own Markdown API on 2026-12-21.

- `junit/` (CORE-475): JUnit results for SC02. `<runner>-run1.xml` and `-run2.xml` are two runs of one commit, captured from
  vitest 5.1.2 (`--reporter=junit`), jest 30.5.2 with jest-junit 17.0.0 (defaults) and pytest 9.2.0 (`--junitxml`); host names and
  timestamps are replaced, the times are as written. The vitest and jest suites hold two tests with the same name. `outcomes.xml` is
  hand-written: one test per result, and one id that both passed and failed. `gtest-disabled.xml` and `jest-todo.xml` are
  hand-written after the source of GoogleTest 1.17.0 (`gtest.cc`) and jest-junit 17.0.0 (`buildJsonResults.js`): a disabled
  test, and a `test.todo`, which jest-junit writes with no child and leaves out of the suite's `tests`.

Invisible characters, CR line endings and caps are built in the tests, not kept here.
