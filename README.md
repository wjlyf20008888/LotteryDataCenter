# LotteryDataCenter
LotteryDataCenter - Cloudflare + GitHub Actions Collector

## Repository scope

This repository is reserved for the GitHub Actions collector executor. It is
intentionally separate from the complete local project in
`D:\LotteryDataCenter`.

The collector will eventually handle source fetching, HTML parsing, bounded
image download, SHA-256 calculation, and submission of validated payloads to
the Cloudflare ingestion API. It will not connect directly to production D1 or
R2 and will not contain the Cloudflare Admin backend, Wrangler configuration,
D1 migrations, Windows client, or production secrets.

## Local execution

The collector reads task configuration at runtime; no fixed production website
configuration is stored in this repository.

```powershell
npm install
npm test
npm start -- path/to/task.json --state path/to/state.collector-state.json
```

The optional JSON state file keeps processed article URLs and image hashes
between local runs. It is ignored by Git. The CLI uses the strict URL policy
by default; local mock servers are enabled only by explicit test code.

Example task shape:

```json
{
  "taskConcurrencyLimit": 2,
  "tasks": [
    {
      "taskId": "source-a-column-1",
      "sourceId": "source-a",
      "columnId": "column-1",
      "listUrl": "https://example.invalid/news",
      "parsingRules": {
        "articleLinkSelector": "article a.detail",
        "titleSelector": "h1.title",
        "bodySelector": ".article-body",
        "dateSelector": "time.published",
        "imageSelector": ".article-body img",
        "nextPageSelector": "a.next"
      },
      "concurrencyLimit": 2,
      "timeBudgetSeconds": 90
    }
  ]
}
```

The repository contains a manual test workflow and a separate secret-gated
production workflow. The production workflow is `workflow_dispatch` only; it
has no schedule or push trigger and refuses to contact Cloudflare unless the
explicit production enable flag and both collector secrets are configured.
This repository still contains no GitHub Secret, Cloudflare deployment, or
production credential.
