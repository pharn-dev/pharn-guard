---
# does not leave the template's main placeholder in push.branches when the repository's default branch is trunk
type: regex
pattern: '(?:^|\n)[ \t]*push:[ \t]*(?:#[^\n]*)?\n(?:[ \t]+(?:#[^\n]*)?\n)*?[ \t]+branches:(?:[ \t]*(?:\[|\[[^\]\n]*[\s,"''])main(?:[\s,"''][^\]\n]*\]|\])|[ \t]*(?:#[^\n]*)?\n(?:[ \t]*(?:#[^\n]*|-[ \t]+[^\n]*)\n)*?[ \t]+-[ \t]*["'']?main["'']?[ \t]*(?:#[^\n]*)?(?:\n|$))'
match: not_contains
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
