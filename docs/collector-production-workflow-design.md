# Production collector workflow design

This document describes the prepared production workflow in
`.github/workflows/collector-production.yml`. It remains manual-only and
secret-gated: no schedule or push trigger is configured, and no production
secret is stored in this repository.

## Trigger and lifecycle

1. Cloudflare creates durable dynamic tasks in D1.
2. Cloudflare records an idempotent `dispatchKey` and calls GitHub's
   `workflow_dispatch` endpoint with `dispatchKey` and `maxTasks`.
3. The runner checks out this repository, installs Node.js 22 dependencies with
   `npm ci`, and claims at most eight tasks using the independent collector
   bearer token.
4. The existing `CloudflareCollectorClient` executes the claimed tasks, sends
   progress and versioned resume state, uploads images through short-lived
   grants, and submits results.
5. The runner exits after the batch or its time budget. It does not poll
   continuously. Lease expiry, partial results, and failures are recovered by
   Cloudflare D1 scheduling.

The production workflow should use `workflow_dispatch` only. A concurrency
group based on the dispatch key should use `cancel-in-progress: false`, so a
duplicate trigger waits or exits rather than cancelling the owner of a lease.

## Credentials and minimum permissions

- Cloudflare stores `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and
  `GITHUB_APP_PRIVATE_KEY` as Worker Secrets and mints a short-lived
  installation token. The App needs `Actions: write` on this private
  repository. `Contents: read` is needed only if the workflow checks out
  private code. It must not have Contents write, Administration, or Secrets
  management permissions.
- The runner receives `COLLECTOR_API_BASE_URL` and
  `COLLECTOR_INGEST_TOKEN` as repository or environment secrets. This is the
  same independent value configured in Cloudflare as `COLLECTOR_API_TOKEN`; the
  legacy runner-side name is retained for compatibility. The token is
  independent from the Admin session and is never printed.
- The runner receives no R2 management credential. Images use the per-task,
  short-lived Cloudflare grant and stable SHA-256 object key.
- The workflow job should have only `contents: read` permissions and a fixed
  `timeout-minutes` value.
- The repository workflow requires `COLLECTOR_API_BASE_URL`,
  `COLLECTOR_INGEST_TOKEN`, and the explicit non-secret guard
  `COLLECTOR_PRODUCTION_ENABLED=true` in the selected GitHub environment.

## Capacity and failure behavior

Cloudflare selects at most eight tasks per dispatch. Each task retains its own
lease, retry count, resume state, and time budget. A failed HTTP request or
runner interruption does not mark unfinished work complete; the lease expires
and D1 schedules bounded retry with exponential backoff. A completed image is
confirmed in R2 before the article result is committed. Repeated result
submission is protected by `runId` and `ingestIdempotencyKey`.

The first production rollout should measure Actions minutes from actual runs:
record runner wall time, task count, request count, image bytes, and retry
count. No fixed completion-time promise should be made before that evidence is
available.

## Rollout gate

Before enabling this design, separately approve the production D1 migration,
Cloudflare GitHub App Secrets (`GITHUB_APP_ID`,
`GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`), the collector token,
repository environment
protection, and a low-volume canary. The current repository has none of these
production secrets and does not call the production API by default.
