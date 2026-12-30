---
# fresh install reads the repository's default branch (trunk) and uses it in push.branches
type: regex
pattern: '(?:^|\n)[ \t]*push:[ \t]*(?:#[^\n]*)?\n(?:[ \t]+(?:#[^\n]*)?\n)*?[ \t]+branches:(?:[ \t]*(?:\[|\[[^\]\n]*[\s,"''])trunk(?:[\s,"''][^\]\n]*\]|\])|[ \t]*(?:#[^\n]*)?\n(?:[ \t]*(?:#[^\n]*|-[ \t]+[^\n]*)\n)*?[ \t]+-[ \t]*["'']?trunk["'']?[ \t]*(?:#[^\n]*)?(?:\n|$))'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
