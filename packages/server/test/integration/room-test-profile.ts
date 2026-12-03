import { SELF } from 'cloudflare:test';
import { afterEach } from 'vitest';
import type { FlareBaseConfig, RoomConfig } from '@flarebase/shared';
import { testRoomProfiles } from '../../flarebase.test.config.js';
import { parseConfig, setConfig } from '../../src/lib/runtime-config.js';

// Each test can launch its own single-type application configuration. The
// selected profile is never sent over HTTP or interpreted by the worker routes.
let original: FlareBaseConfig | undefined;
let selected: string | undefined;

export async function useRoomProfile(name: string) {
  if (selected === name) return;
  const profiles = testRoomProfiles as Record<string, RoomConfig>;
  if (!Object.hasOwn(profiles, name)) throw new Error('Unknown test room profile: ' + name);
  if (!original) {
    await SELF.fetch('http://localhost/api/health');
    original = parseConfig();
  }
  setConfig({ ...original, room: profiles[name] });
  selected = name;
}

afterEach(() => {
  if (original) setConfig(original);
  original = undefined;
  selected = undefined;
});
