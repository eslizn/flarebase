---
sidebar_position: 12
---

# Limits

FlareBase has one primary database per deployment. The API limits below are separate from the underlying [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

| Table API operation | FlareBase limit |
| --- | --- |
| List | 100 records by default; at most 1,000 per page |
| OR filters | 5 conditions per OR group |
| List response budget (`maxResponseBytes`) | At least 512 bytes when specified |
| Mixed batch | At most 100 inserts, updates, and deletes combined; record IDs must be distinct |
| Filtered batch | At most 100 authorized matches; more rejects the entire write, with no truncation |
| Batch JSON request | At most 1 MiB |
| Materialized batch data and authorization snapshots | At most 8 MiB combined |

Table batches are atomic. The public table API has no raw SQL or cross-table transaction operation. Prefer indexed queries and paginate large reads. See [Defining Tables](/docs/database/defining-tables) and [Advanced Operations](/docs/database/advanced).
