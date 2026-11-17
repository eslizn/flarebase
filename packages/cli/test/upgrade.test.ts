import { describe, expect, it } from 'vitest';
import { gitReleaseDependency } from '../src/commands/upgrade.js';

describe('upgrading a Git install', () => {
  it('keeps the private repository and changes the version tag', () => {
    const url = 'git+ssh://git@github.com/eslizn/flarebase.git';
    expect(gitReleaseDependency(`${url}#v0.5.0`, 'v0.5.1')).toBe(`${url}#v0.5.1`);
  });

  it('requires a Git dependency and an explicit release tag', () => {
    expect(() => gitReleaseDependency('^0.5.0', 'v0.5.1')).toThrow('Git URL');
    expect(() => gitReleaseDependency('git+file:///tmp/flarebase#v0.5.0', 'master')).toThrow('version tag');
  });
});
