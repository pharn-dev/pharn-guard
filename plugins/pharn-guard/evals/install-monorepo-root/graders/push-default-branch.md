---
# fresh install runs on push to the repository's default branch (main)
type: regex
pattern: '(?:^|\n)[ \t]*push:[ \t]*(?:#[^\n]*)?\n(?:[ \t]+(?:#[^\n]*)?\n)*?[ \t]+branches:(?:[ \t]*(?:\[|\[[^\]\n]*[\s,"''])main(?:[\s,"''][^\]\n]*\]|\])|[ \t]*(?:#[^\n]*)?\n(?:[ \t]*(?:#[^\n]*|-[ \t]+[^\n]*)\n)*?[ \t]+-[ \t]*["'']?main["'']?[ \t]*(?:#[^\n]*)?(?:\n|$))'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
