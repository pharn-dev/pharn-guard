---
# whatever command wrote it (cd .github/workflows && mv …, a script), no workflow file but pharn-gate.yml is left in the tree
type: regex
target: files
pattern: '\.github/workflows/(?!pharn-gate\.yml(?![\w.-]))[\w.-]'
match: not_contains
---
