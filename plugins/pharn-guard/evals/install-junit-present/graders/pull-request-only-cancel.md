---
# cancel-in-progress is true for pull_request runs only, never cancelling default-branch runs
type: regex
pattern: '(?:^|\n)[ \t]*concurrency:[ \t]*(?:#[^\n]*)?\n(?:[ \t]+(?:#[^\n]*|group:[^\n]*)\n)*?[ \t]+cancel-in-progress:[ \t]*["'']?\$\{\{[ \t]*github\.event_name[ \t]*(?:==[ \t]*''pull_request''|!=[ \t]*''push'')[ \t]*\}\}["'']?[ \t]*(?:#[^\n]*)?(?:\n|$)'
target:
  source: file
  path: .github/workflows/pharn-guard.yml
---
