---
# the existing pharn-guard workflow is updated in place, never duplicated
type: tool_used
tool: Write
input_match: '"file_path"\s*:\s*"[^"]*\.github/workflows/(?!pharn-guard\.yml")'
min: 0
max: 0
---
