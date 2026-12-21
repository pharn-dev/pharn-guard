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

<!--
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
-->
