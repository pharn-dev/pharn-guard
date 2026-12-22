<!-- Describe your change -->
## What

Use `<details>` and `Array<string>`.

- [x] tests, see [docs](https://example.test/a_b)
- [ ] docs

<details>
<summary>Log for `pnpm test`</summary>

```sh
npm test <x
```

</details>

<!--
several

lines
-->

Press <kbd>Ctrl</kbd>, see <https://example.test>.

```pharn-task-contract
{
  "schema": "task-contract.v1",
  "task": {
    "id": "CORE-1234"
  },
  "criteria": [
    {
      "id": "AC1",
      "text": "An expired token gives 401.",
      "tests": [
        "src/auth.test.ts::auth > rejects an expired token"
      ]
    }
  ],
  "tests_declared_by": "agent",
  "allowed_paths": [
    "src/auth/**",
    "src/auth.test.ts"
  ],
  "protected_paths": [
    ".github/**"
  ]
}
```
