---
sidebar_position: 1
---

# Cost Analysis

FlareBase is open source. A hosted deployment consumes the resources of its Cloudflare account and any optional external services you configure. Estimate costs from a representative workload instead of assuming a fixed per-user price.

| Workload | What to track |
| --- | --- |
| API, authentication, and functions | Worker requests, compute, and D1 database activity |
| Table operations | D1 rows read and written and stored data, including indexes |
| Files | R2 storage and operations, including multipart uploads |
| Realtime and Room | Durable Object activity and retained state |
| Optional features | Usage on enabled services, such as email or vector search |

Authentication state and business data share one D1 database. A workspace does not provision a separate database or receive independent capacity. Measure a mix of sign-ins, reads, writes, and batches; track storage growth and inspect the queries that read the most rows.

See [Database Pricing](/docs/database/pricing) for the D1 meter and [Cost Optimization](/docs/guides/cost-optimization) for application-level changes.
