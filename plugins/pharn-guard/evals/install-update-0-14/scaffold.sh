#!/usr/bin/env bash
# Builds a small Node project that already runs pharn-gate 0.14.0 as set up by
# the pharn-gate-install skill before the rename to pharn-guard: .pharn/ci.yml
# with a threshold of 80, .github/workflows/pharn-gate.yml pinned to the
# v0.14.0 release commit (8a54419776665de3ce43e6266586c069a7e80fe6) under
# pharn-dev/pharn-gate, on pull_request and on pushes to main with
# pull-request-only cancelling, and the CLI as an npm devDependency
# (pharn-gate 0.14.0, deprecated on npm in favour of pharn-guard) behind a
# `check` script. Everything is committed on main. Tests run on Node's own test
# runner; nothing is installed and no network is needed.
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
    "check": "pharn-gate check"
  },
  "devDependencies": {
    "pharn-gate": "0.14.0"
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
        "pharn-gate": "0.14.0"
      }
    },
    "node_modules/pharn-gate": {
      "version": "0.14.0",
      "resolved": "https://registry.npmjs.org/pharn-gate/-/pharn-gate-0.14.0.tgz",
      "integrity": "sha512-+KCNmZ02CEUnIXYdMpHSi5WbH9Aae0EMJgm2wv91p1f9KqsRFUTZfh7rbpd0ppOzyr4RdPWI7w/zcKNyaHJLdA==",
      "deprecated": "pharn-gate is now pharn-guard: use npx pharn-guard (the pharn-gate command keeps working until 1.0)",
      "dev": true,
      "license": "Apache-2.0",
      "bin": {
        "pharn-ci": "index.js",
        "pharn-gate": "index.js"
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
# pharn-gate settings. The pharn-gate Action and `pharn-gate check` both read this file.
coverage:
  file: coverage/lcov.info
  threshold: 80
EOF
cat > .github/workflows/pharn-gate.yml <<'EOF'
name: pharn-gate
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: pharn-gate-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  pharn-gate:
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
      - id: pharn-gate
        uses: pharn-dev/pharn-gate@8a54419776665de3ce43e6266586c069a7e80fe6 # v0.14.0
        timeout-minutes: 5
        with:
          test-integrity: warn
      - if: always() && steps.pharn-gate.outputs.report-path != ''
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: pharn-gate-report
          path: ${{ steps.pharn-gate.outputs.report-path }}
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
commit "ci: pharn-gate 0.14.0"
