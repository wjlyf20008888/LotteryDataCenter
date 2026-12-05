# Collector layout

The executor is deliberately divided from the Cloudflare Worker:

- `src/types.ts` and `src/task.ts` — runtime task/result contracts and JSON validation.
- `src/http/` — timeout, retry, connection reuse through Node fetch, and response limits.
- `src/security/` — exact URL validation, DNS/private-address checks, and redirect policy.
- `src/parsing/` — per-task CSS selector parsing with relative URL and entity handling.
- `src/images/` — bounded streaming reads and Node crypto SHA-256.
- `src/storage/` — in-memory and optional local JSON deduplication state.
- `src/collector.ts` — task isolation, controlled concurrency, time budgets, and cursors.
- `src/control-plane/client.ts` — independent Cloudflare lease, progress, image-grant and result adapter.
- `src/cli.ts` — local JSON task-file entry point.
- `tests/` — local mock HTTP server tests only.

The executor must never contain Admin UI code, D1 migrations, Wrangler
bindings, Windows client code, or production credentials. Cloudflare ingestion
is available only through the explicit `CloudflareCollectorClient`; it uses a
separate bearer token, never an Admin cookie. The adapter receives task JSON at
runtime, uploads images through short-lived per-image grants, and reports a
result only after Cloudflare confirms the R2 object.

Each partial task also returns a versioned `resumeState` suitable for a D1
JSON column:

```json
{
  "schemaVersion": 1,
  "taskId": "source-a-column-1",
  "sourceId": "source-a",
  "columnId": "column-1",
  "pageUrl": "https://example.invalid/news?page=2",
  "articleIndex": 3,
  "attempt": 0,
  "reason": "time-budget",
  "updatedAt": "2026-12-05T00:00:00.000Z"
}
```

`ImageMetadata.storageStatus` remains `local-only` for the standalone local
CLI. When the control-plane adapter is used, it changes to `uploaded` only
after the image grant completion endpoint confirms the R2 object. Articles
carry `ingestIdempotencyKey` so result retries are safe.
