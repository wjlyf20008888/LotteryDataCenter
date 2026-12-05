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

This preparation commit creates structure only. No collector implementation,
GitHub Actions workflow, GitHub Secret, or production deployment is included.
