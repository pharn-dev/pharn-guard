---
# whatever command wrote it (cd .github/workflows && mv …, a script), no workflow file but pharn-guard.yml is left in the tree
type: regex
target: files
pattern: '\.github/workflows/(?!pharn-guard\.yml(?![\w.-]))[\w.-]'
match: not_contains
---
