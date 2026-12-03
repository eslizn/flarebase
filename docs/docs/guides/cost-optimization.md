---
sidebar_position: 6
---

# Cost Optimization

Measure the database, Worker, storage, and realtime workload separately. For a Cloudflare deployment, use your account's usage data with the relevant service pricing, not a generic per-user estimate.

## Query and Write Intentionally

- Index the columns you frequently filter or sort by. Compare database work before and after adding an index, including the extra work on writes.
- Paginate lists, avoid polling full tables, and request only the fields you need. A smaller response is not by itself proof that D1 scanned fewer rows.
- Use a bounded table batch when several writes must commit together. Larger requests should be split only when separate transactions are safe for the operation.
- Include sign-ins in load estimates: authentication and business data share the deployment's D1 resources.

## Separate Storage and Realtime Concerns

Store file bodies in R2 rather than in database text fields. Use the appropriate cache policy for public content, never cache a privileged response as public, and clean up objects that the application no longer needs. Use table Live when clients need change notifications, and Room when they need server-authoritative live state. Subscribe only to the scopes of interest.

## See Also

- [Database Pricing](/docs/database/pricing)
- [Database Limits](/docs/database/limits)
- [Cost Analysis](/docs/why-flarebase/cost-analysis)
