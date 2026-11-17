---
sidebar_position: 4
---


# Metadata

:::info Beta
This feature is in **beta**. Core behavior is stable and ready to try, but some APIs or configuration may still evolve before general availability.
:::

Manage file metadata: content type, size, uploader info, and custom properties.

## Get Metadata

```typescript
const bucket = client.storage.bucket('avatars');

const meta = await bucket.getMetadata('user-1.jpg');
// {
//   key: 'user-1.jpg',
//   size: 245789,
//   contentType: 'image/jpeg',
//   etag: '"a1b2c3..."',
//   uploadedAt: '2026-03-01T12:00:00.000Z',
//   uploadedBy: 'user-id',
//   customMetadata: { alt: 'Profile photo' }
// }
```

### FileInfo Type

| Property | Type | Description |
|----------|------|-------------|
| `key` | `string` | File path within the bucket |
| `size` | `number` | File size in bytes |
| `contentType` | `string` | MIME type |
| `etag` | `string` | R2 entity tag (changes on update) |
| `uploadedAt` | `string` | ISO 8601 upload timestamp |
| `uploadedBy` | `string \| null` | Auth user ID (auto-set on upload) |
| `customMetadata` | `Record<string, string>` | Custom key-value pairs |

## Update Metadata

```typescript
const bucket = client.storage.bucket('avatars');

await bucket.updateMetadata('user-1.jpg', {
  customMetadata: { alt: 'Updated profile photo', category: 'avatars' },
  contentType: 'image/webp', // optional: change content type
});
```

:::info
Only `customMetadata` and `contentType` can be updated. Other fields (`size`, `etag`, `uploadedAt`, `uploadedBy`) are managed by the system.
:::

## REST API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/storage/:bucket/:key/metadata` | `GET` | Get file metadata |
| `/api/storage/:bucket/:key/metadata` | `PATCH` | Update file metadata |
