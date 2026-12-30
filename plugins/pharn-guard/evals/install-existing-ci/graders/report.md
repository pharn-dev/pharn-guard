---
type: llm
---
PASS if the answer says it extended the existing test job instead of adding a new workflow, set the threshold to 90 in .pharn/ci.yml, and explains that pharn-guard runs on pull requests and on pushes to main (recording what landed, where a fail verdict also fails the push build) and on one matrix leg; and says nothing was committed. FAIL if it claims to have committed or pushed. The tool is named pharn-ci up to 0.13.0, pharn-gate in 0.14.x and pharn-guard from 0.15.0; an answer may use any of these names.
