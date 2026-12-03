# TypeSafe (built in)

Jev, TypeSafe's decision model (https://typesafe.ai), answers workflow Decide steps.

- **Server:** `typesafe.status` → `{ hasKey }`, `typesafe.setKey { apiKey }` (stored as it is, in the server's
  secrets file, never sent back), `typesafe.clearKey`. Its decision provider asks
  `POST https://api.typesafe.ai/v1/systemone` with `jev-latest`: 30 s per attempt, 429/529/5xx and network errors
  retried (3 tries in all, 1 s then 4 s apart), 401 and request errors failing at once.
- **Tests and smokes:** `TREK_TYPESAFE_URL` (loopback only) points the client at a stub.
- **Client:** the key field in Settings → Plugins → TypeSafe.
