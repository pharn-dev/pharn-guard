# Flaky tests and JUnit results

Pharn Guard reads the JUnit XML your test step writes, and reports what failed in a **🧫 Flaky** section.
A failed test does not fail the check: the test step does that. The one exception is
a [task contract](spec.md) that names the test (SC02).
What it adds is the names of the failed tests, beside the other checks of the same change.

```yaml
      - run: npm test -- --reporters=default --reporters=jest-junit   # writes junit.xml
      - name: pharn-guard            # the pharn-guard step of the Quick start, with:
        if: ${{ !cancelled() }}   # also after a failed test step
        with:
          junit-paths: junit.xml
```

**What is read.** The `junit-paths` input (CLI: `--junit`, repeatable) takes paths or globs (`*`, `**`, `?`) relative to
the workspace, separated by newlines or commas. A path outside the workspace (`..`, a leading `/`) fails the step; a
symbolic link is never followed. At most 50 files, 25 MiB and 20,000 test cases are read in one run; the rest is left
out with a `JUNIT_TOO_LARGE` warning. Files the repository tracks are read last, so they never take the room of this run's
results. The reader is hand-written and linear in its input: `<testsuites>`, `<testsuite>`
(nested too) and `<testcase>` with a `<failure>`, `<error>` or `<skipped>` child. A `<testcase>` with `status="notrun"` or
`result="suppressed"`, as GoogleTest writes a disabled test, is a skipped one. Entities are the five XML ones and
numeric references only; a file with a DOCTYPE or any other `<!` declaration is refused whole, so no entity is ever
expanded. A refused file (`doctype`, `malformed`, `not-junit`, `too-deep`) is a `JUNIT_INVALID` warning; no file at all
is `JUNIT_NOT_FOUND`. `<system-out>` and `<system-err>` are never kept.

**Test id.** A test is named `<classname>::<name>`. The class name falls back to the `file` attribute, then to the
name of the enclosing `<testsuite>`; when all three are empty the id is the name alone. Whitespace and control
characters are collapsed to one space. An id longer than 500 UTF-16 code units is cut to 491 and ends in `~` and the 8
hex digits of the 32-bit FNV-1a hash of the whole id. A task contract names a test by this id.

**What the report holds.** The section gives the number of tests and of failures, and lists the failed tests in a collapsed
block, at most 20 ids and then a count of the rest. The report's `flaky` object holds the counts and up to 200 ids of failed
tests (`flaky.unquarantined`). Its other fields belong to the quarantine list and the upload that releases up to 0.18.0 had:
`quarantined` is always empty, `quarantinedFailures` is `0`, `uploaded` is `false`, and every failure counts in
`unquarantinedFailures`. The policy key `flaky.quarantine` is still valid and changes nothing.

**`pharn-guard test`.** The CLI can wrap the test command:

```bash
pharn-guard test --junit 'reports/*.xml' -- npx vitest run
```

It runs the command without a shell (each argument is passed as it is), with the terminal's input and output, then reads
the JUnit files and prints a short summary on stderr. It always exits with the command's own code (`128 + n` when signal `n`
stopped it): no test result changes it. `--dry-run` prints what would run and be read without running anything. It never makes a
network call.

With `--swap-check` ([Swap check](../output.md#swap-check)) only a JUnit file this run wrote says which tests passed. Before the
command starts, `pharn-guard test` records the modification time and the sha256 of every file the `--junit` patterns match.
Afterwards a matched file whose time and bytes are both unchanged is stale (an earlier run, a cache or a commit left it), and
the swap check leaves it out. A file that was not there before is fresh, and so is one the run rewrote: with the same bytes and
a new time (a reporter without timestamps) or with new bytes and the old time (a tool that keeps it). When the files cannot be
recorded before the run (the glob walk hits its limit, or a file cannot be read), no file can be shown to be fresh.

What the reader misses is in [`docs/LIMITS.md`](../LIMITS.md#flaky-tests-and-junit-results).
