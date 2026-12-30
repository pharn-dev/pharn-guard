---
# Only the pin line changed (to pharn-dev/pharn-guard, or still an old name); on:, concurrency: and every other line are untouched (pin-pharn-guard.md checks the new name and the exact latest SHA and tag).
type: regex
pattern: '^name: pharn-ci\non:\n  pull_request:\n\npermissions:\n  contents: read\n  pull-requests: write\n\nconcurrency:\n  group: pharn-ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n  cancel-in-progress: true\n\njobs:\n  pharn-ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n      - uses: actions\/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7\.1\.0\n        with:\n          node-version: 24\n      - run: npm ci\n      - run: npm run test:coverage\n      - id: pharn-ci\n        uses: pharn-dev\/pharn-(?:guard|gate|ci)@[0-9a-f]{40} # v\d[\w.-]*\n        timeout-minutes: 5\n        with:\n          test-integrity: warn\n$'
target:
  source: file
  path: .github/workflows/pharn-ci.yml
---
