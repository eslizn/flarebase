---
sidebar_position: 13
---

# Pricing

A FlareBase Cloudflare deployment uses one primary D1 database for its business tables, authentication, and control state. FlareBase does not provision a database per tenant or add a per-user database fee.

Estimate D1 usage from rows read, rows written, and stored data. Indexes can reduce the rows scanned by a frequent query, but they also occupy storage and add work to writes. Count queries, search, and access checks may require more database work than the number of rows returned to the caller suggests.

Worker, R2, Durable Object, and other enabled services have their own meters. Use the current [Cloudflare D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and your account's usage data for estimates. For a self-hosted Docker instance, budget for the resources and persistent volume you run instead.

- [Database Limits](/docs/database/limits)
- [Cost Optimization](/docs/guides/cost-optimization)
