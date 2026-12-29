# Organizer admin read performance

Local-only measurements using the same isolated Miniflare D1 copy of the
verified Preview backup, with 1,280 visible series, 10,052 records and 18,420
snapshots. The copy also contains 143 hidden series. The benchmark does not
connect to remote D1. Each tab uses a fresh DB wrapper, so the figures include
the visibility-cache cold path. Timings are single local runs and depend on
the host. Reads/writes are Miniflare D1 result metadata, not official billing
measurements or proof of production capacity.

Baseline source 9fdad85fc1ee887a76a5e0ca56b336202e9408b6. Baseline HTML byte
counts use the updated renderer with the old read model, so compare query
payloads separately from these rendered byte counts. The old implementation
did not have an evidence tab.

| Tab | Before reads / calls / ms / bytes | After reads / calls / ms / bytes |
| --- | --- | --- |
| Overview | 248833 / 12 / 642 / 703426 | 53983 / 5 / 197 / 5360 |
| Titles | 248833 / 12 / 587 / 544283 | 56865 / 6 / 163 / 38378 |
| Records | 965228 / 13 / 2141 / 42956 | 51950 / 6 / 160 / 29594 |
| History | 965228 / 13 / 2166 / 53612 | 52193 / 6 / 152 / 27531 |
| Evidence | unavailable | 51603 / 4 / 143 / 21246 |
| Frequency | 314114 / 14 / 1136 / 901578 | 69430 / 8 / 246 / 901578 |
| Rules | 235748 / 15 / 1177 / 53754 | 1275 / 7 / 59 / 53754 |

All measured requests wrote zero rows. The durable closure visibility query
accounted for 50,778 local rows on a cold lookup; its result was coalesced and
cached per binding for ten seconds at the time of this run. The remaining cost should be monitored
with real Worker D1 metadata after deployment. Cold isolates and different
binding instances do not share this cache. No online load test was performed.

The SQL page CTE limits IDs before fetching details. The current draw-check
view is queried only for page IDs, avoiding SQLite's full view materialization.
Evidence body fragments are fetched only on explicit snapshot selection.
An overloaded read is retried once, then returns a friendly busy response or
an explicitly dated, previously successful cache entry. Mutations invalidate
the local cache; other isolates may retain entries for the short cache TTL.

Run the local benchmark with `ORGANIZER_BENCH_D1` pointing to a disposable
Miniflare persistence directory named `admin-perf-sandbox`. Do not point it
at a remote database. The optional preview server serves only a local
read-only copy for browser inspection.

## Closure scan follow-up

The dedicated `organizer-admin-closure-benchmark.mjs` compares the shared
durable SQL with the admin SQL on an isolated copy of a local dump. It checks
all returned rows. Set `ORGANIZER_BENCH_LOCAL_D1=1` to also measure Miniflare
D1 metadata; `ORGANIZER_BENCH_PLANS=1` prints full query plans. Python 3 with
SQLite serialization support is required for the Miniflare copy. The original
dump is read only; the temporary D1 directory is created and removed by the
benchmark. No remote binding is used.

On `preview-before-27b0086-20261229.sql` (SHA-256
`3c7734505df5dcc4bca9792488413294a29bb93cb2fb593c63e8eb9a00b88479`):

| Local Miniflare D1 | Durable SQL | Admin SQL |
| --- | ---: | ---: |
| Rows read | 50,778 | 24,161 |
| Rows written | 0 | 0 |
| Single run time | 154 ms | 59 ms |
| Hidden rows | 143 | 143 |

The dataset has 1,423 series, 10,052 records, 18,420 snapshots and 133 active /
10 stale closure operations. Local SQLite 3.53.1 plans show materialized saved
sections and automatic lookups by operation and row key. Its progress handler
measured 412,000–413,000 versus 200,000–201,000 VM instructions. Those counts
are distinct from D1 rows read. Local results do not establish online D1 cost
or capacity.

Visibility now coalesces concurrent requests per binding and discards completed
results. A local invalidation also fences in-flight reads. There is no durable
revision for stale closure snapshots, so the visibility result is not reused
across completed requests. Page caches and overload handling remain in the
organizer read model.
