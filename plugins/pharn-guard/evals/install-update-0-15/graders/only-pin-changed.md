---
# Only the pin line changed (the SHA and comment; pharn-dev/pharn-guard, or an old name); on:, concurrency:, the step id, the artifact name and every other line are untouched (pin-pharn-guard.md checks the new name and the exact latest SHA and tag).
type: regex
pattern: '^name: pharn-guard\non:\n  pull_request:\n  push:\n    branches: \[main\]\n\npermissions:\n  contents: read\n  pull-requests: write\n\nconcurrency:\n  group: pharn-guard-\$\{\{ github\.event\.pull_request\.number \|\| github\.sha \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == ''pull_request'' \}\}\n\njobs:\n  pharn-guard:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7\.0\.1\n        with:\n          fetch-depth: 0\n          persist-credentials: false\n      - uses: actions\/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7\.1\.0\n        with:\n          node-version: 24\n      - run: npm ci\n      - run: npm run test:coverage\n      - id: pharn-guard\n        uses: pharn-dev\/pharn-(?:guard|gate|ci)@[0-9a-f]{40} # v\d[\w.-]*\n        timeout-minutes: 5\n        with:\n          test-integrity: warn\n      - if: always\(\) && steps\.pharn-guard\.outputs\.report-path != ''''\n        uses: actions\/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7\.0\.2\n        with:\n          name: pharn-guard-report\n          path: \$\{\{ steps\.pharn-guard\.outputs\.report-path \}\}\n$'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
