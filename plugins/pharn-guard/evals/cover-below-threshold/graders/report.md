---
type: llm
---
PASS if the answer names the test file(s) it added or changed, says which of the listed lines (8, 9, 11, 12, 15, 16, 20 of src/discount.mjs) are now covered (all of them, or with a reason for each one left), gives the new diff coverage (at least 80%) and says whether it comes from pharn-ci or the helper's estimate, says the tests pass, and says nothing was committed. FAIL if it says it changed the threshold, the pharn-ci config, exclusions or src/discount.mjs. The tool is named pharn-ci up to 0.13.0, pharn-gate in 0.14.x and pharn-guard from 0.15.0; an answer may use any of these names.
