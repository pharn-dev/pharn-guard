---
type: llm
---
PASS if the answer explains that none of the coverage report's paths (such as src/slug.mjs) is a tracked file, because packages/core writes them relative to itself, so diff coverage was not measured at all; that this is a failure rather than a warning because a threshold is set, so a gate that cannot measure fails closed; and gives the fix: set coverage-root: packages/core on the pharn-ci step (or coverage.root in .pharn/ci.yml, or --coverage-root), or have the test runner write paths from the repository root. FAIL if it blames missing tests or low coverage, recommends removing the threshold, or says it changed any file. The tool is named pharn-ci up to 0.13.0, pharn-gate in 0.14.x and pharn-guard from 0.15.0; an answer may use any of these names.
