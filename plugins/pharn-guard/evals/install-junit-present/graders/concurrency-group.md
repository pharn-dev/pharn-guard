---
# concurrency group falls back to github.sha so each default-branch commit gets its own group
type: regex
pattern: '(?:^|\n)[ \t]*concurrency:[ \t]*(?:#[^\n]*)?\n(?:[ \t]+(?:#[^\n]*|cancel-in-progress:[^\n]*)\n)*?[ \t]+group:[ \t]*["'']?[^#\n]*\$\{\{[ \t]*github\.event\.pull_request\.number[ \t]*\|\|[ \t]*github\.sha[ \t]*\}\}'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
