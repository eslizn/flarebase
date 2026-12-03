---
sidebar_position: 6
---

# Pricing

:::caution Alpha
This feature is in **alpha**. APIs and behavior may change without notice. Not recommended for production use.
:::

## Edge (Cloudflare)

Estimate Cloudflare usage from the operations your app performs:

| Resource | Used for |
|----------|----------|
| D1 reads and writes | Device registration, lookup, metadata updates, and removal |
| D1 storage | Device tokens and metadata |
| KV operations and storage | Delivery logs retained for 24 hours |
| Workers requests | Push API endpoints |

Delivery uses Firebase Cloud Messaging and requires a Firebase project and FCM credentials.
