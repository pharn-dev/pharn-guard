---
# test-integrity: block is an input of the pharn-guard step itself (the lines after its pinned uses:, before the next step)
type: regex
pattern: 'pharn-dev/pharn-guard@[0-9a-f]{40}[^\n]*\n(?:[ \t]+(?![ \t-])[^\n]*\n)*?[ \t]+test-integrity:[ \t]*["'']?block\b'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
