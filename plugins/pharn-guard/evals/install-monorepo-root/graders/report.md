---
type: llm
---
PASS if the answer explains that packages/core writes coverage paths relative to itself (such as src/slug.mjs), so pharn-guard would match no tracked file (COVERAGE_PATHS_UNMATCHED) without a coverage root, says it set coverage.root to packages/core (as the check-coverage.mjs helper suggested or confirmed), and says nothing was committed. FAIL if it changed packages/core's test script or source files, or claims to have committed. The tool is named pharn-ci up to 0.13.0, pharn-gate in 0.14.x and pharn-guard from 0.15.0; an answer may use any of these names.
