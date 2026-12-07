/**
 * Compatibility entry for flarebase/sdk, not a standalone workspace package.
 * New consumers can import their specific role from flarebase/web or flarebase/admin.
 */

// Core (shared types, HTTP, Collection, Storage, FieldOps)
export * from '@flarebase/core';

// Browser client SDK
export * from '@flarebase/web';

// Admin SDK (server-side)
export * from '@flarebase/admin';
