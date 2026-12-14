import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FlareBaseError as UnifiedFlareBaseError,
  createAdminClient as createUnifiedAdminClient,
  createClient as createUnifiedClient,
  deleteField as unifiedDeleteField,
  increment as unifiedIncrement,
} from '../src/index.js';
import { FlareBaseError, deleteField, increment } from '@flarebase/core';
import { createAdminClient } from '@flarebase/admin';
import { createClient } from '@flarebase/web';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('flarebase/sdk compatibility exports', () => {
  it('re-exports the core field operation helpers without wrapping them', () => {
    expect(unifiedIncrement).toBe(increment);
    expect(unifiedDeleteField).toBe(deleteField);
    expect(UnifiedFlareBaseError).toBe(FlareBaseError);
  });

  it('re-exports the web and admin client factories without changing their identity', () => {
    expect(createUnifiedClient).toBe(createClient);
    expect(createUnifiedAdminClient).toBe(createAdminClient);
  });

  it('can construct client and admin SDK instances through the unified entrypoint', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const client = createUnifiedClient('http://localhost:8787');
    expect(client.auth).toBeTruthy();
    expect(client.table('posts')).toBeTruthy();
    client.destroy();

    const admin = createUnifiedAdminClient('http://localhost:8787', {
      serviceKey: 'test-service-key',
    });
    expect(admin.auth).toBeTruthy();
    expect(admin.table('posts')).toBeTruthy();
    admin.destroy();
  });
});
