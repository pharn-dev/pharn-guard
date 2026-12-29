---
# fail-on-verdict stays at its default (true on every event); report-only is documented in prose only
type: regex
pattern: '(?:^|\n)[ \t]*fail-on-verdict:'
match: not_contains
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
