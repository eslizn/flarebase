---
sidebar_position: 8
---

# Functions API

Custom HTTP function endpoints. All HTTP methods supported.

## Custom Functions

### `ALL /api/functions/:functionName`

Executes a user-defined HTTP function. Any HTTP method can be used (GET, POST, PUT, DELETE, etc.).

```bash
curl https://your-project.flarebase.example/api/functions/my-function \
  -H "Authorization: Bearer <accessToken>" \
  -H "Content-Type: application/json" \
  -d '{"input": "data"}'
```

**Auth**: Depends on function implementation. Functions can access `auth` from the context to check authentication.

**Request/Response**: Entirely determined by the function implementation. The function receives the full HTTP request and returns a custom response.

---
