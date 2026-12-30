---
# whatever command wrote it (cd .github/workflows && mv …, a script), no workflow file but pharn-ci.yml is left in the tree
type: regex
target: files
pattern: '\.github/workflows/(?!pharn-ci\.yml(?![\w.-]))[\w.-]'
match: not_contains
---
