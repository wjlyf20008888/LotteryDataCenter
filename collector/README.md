# Collector layout

The planned executor is deliberately divided from the Cloudflare Worker:

- `src/sources/` — source allowlists and HTTP retrieval policy.
- `src/parsers/` — pure HTML-to-record parsing and validation.
- `src/images/` — bounded image download, content validation, and SHA-256.
- `src/ingest/` — authenticated, idempotent HTTPS submission to the Worker API.
- `src/jobs/` — small, resumable collector entry points for Actions.
- `tests/` — parser fixtures and low-volume unit/integration tests.

No implementation is added in this preparation step. The executor must never
contain Admin UI code, D1 migrations, Wrangler bindings, Windows client code,
or production credentials.
