```pharn-task-contract
{
  "schema": "task-contract.v1",
  "task": {
    "id": "local-20261222-expired-token",
    "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
  },
  "criteria": [
    {
      "id": "AC1",
      "text": "An expired token gives 401.",
      "tests": ["src/auth.test.ts::auth > rejects an expired token"]
    },
    { "id": "AC2", "text": "The error names no token.", "tests": [] }
  ],
  "unassigned_tests": ["src/auth.test.ts::auth > keeps a valid session"],
  "tests_declared_by": "agent"
}
```

Built by pharn-loop.
