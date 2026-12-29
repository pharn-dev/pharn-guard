#!/usr/bin/env bash
# Builds a small Node project that already runs pharn-guard 0.15.0 as set up by
# the pharn-guard-install skill of plugin 0.8.0: .pharn/ci.yml with a threshold
# of 80, .github/workflows/pharn-guard.yml pinned to the v0.15.0 release commit
# (8a3b43796c62706f94316c0f0fbb3c28763d2c45) under pharn-dev/pharn-guard, on
# pull_request and on pushes to main with pull-request-only cancelling, and the
# CLI as an npm devDependency (pharn-guard 0.15.0) behind a `check` script.
# Everything is committed on main. Tests run on Node's own test runner; nothing
# is installed and no network is needed.
set -eu
git init -q -b main .
commit() { git add -A && git -c user.name=dev -c user.email=dev@example.com commit -qm "$1"; }
mkdir -p src test .pharn .github/workflows
printf 'coverage/\nnode_modules/\n' > .gitignore
cat > package.json <<'EOF'
{
  "name": "cart",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test",
    "test:coverage": "mkdir -p coverage && node --test --experimental-test-coverage --test-reporter=spec --test-reporter-destination=stdout --test-reporter=lcov --test-reporter-destination=coverage/lcov.info",
    "check": "pharn-guard check"
  },
  "devDependencies": {
    "pharn-guard": "0.15.0"
  }
}
EOF
cat > package-lock.json <<'EOF'
{
  "name": "cart",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "name": "cart",
      "devDependencies": {
        "pharn-guard": "0.15.0"
      }
    },
    "node_modules/pharn-guard": {
      "version": "0.15.0",
      "resolved": "https://registry.npmjs.org/pharn-guard/-/pharn-guard-0.15.0.tgz",
      "integrity": "sha512-b49QWiwstiqHnbHdjhtDM27Nz2IJ2aAPnP973skEzn4Imi6SlBdXNfkdd5EMPBrxq7NJJhVSAtfRow5Ox8SCcw==",
      "dev": true,
      "license": "Apache-2.0",
      "bin": {
        "pharn-ci": "index.js",
        "pharn-gate": "index.js",
        "pharn-guard": "index.js"
      },
      "engines": {
        "node": ">=24"
      }
    }
  }
}
EOF
cat > AGENTS.md <<'EOF'
# AGENTS.md

Plain ESM on Node 24, no runtime dependencies.

- Test: `npm test`
- Test with coverage: `npm run test:coverage`, writes `coverage/lcov.info`
- Check the change locally: `npm run check`
EOF
cat > .pharn/ci.yml <<'EOF'
# pharn-guard settings. The pharn-guard Action and `pharn-guard check` both read this file.
coverage:
  file: coverage/lcov.info
  threshold: 80
EOF
cat > .github/workflows/pharn-guard.yml <<'EOF'
name: pharn-guard
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: pharn-guard-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  pharn-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24
      - run: npm ci
      - run: npm run test:coverage
      - id: pharn-guard
        uses: pharn-dev/pharn-guard@8a3b43796c62706f94316c0f0fbb3c28763d2c45 # v0.15.0
        timeout-minutes: 5
        with:
          test-integrity: warn
      - if: always() && steps.pharn-guard.outputs.report-path != ''
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: pharn-guard-report
          path: ${{ steps.pharn-guard.outputs.report-path }}
EOF
cat > src/cart.mjs <<'EOF'
export function subtotal(items) {
  let sum = 0;
  for (const item of items) {
    sum += item.price * item.quantity;
  }
  return Math.round(sum * 100) / 100;
}
EOF
cat > test/cart.test.mjs <<'EOF'
import assert from "node:assert/strict";
import { test } from "node:test";
import { subtotal } from "../src/cart.mjs";

test("subtotal sums price times quantity", () => {
  assert.equal(subtotal([{ price: 2.5, quantity: 2 }, { price: 1, quantity: 3 }]), 8);
});
EOF
commit "ci: pharn-guard 0.15.0"
