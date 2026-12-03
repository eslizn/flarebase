/**
 * room-config-normalization.test.ts — Config Normalization Gate
 *
 * Validates that the config normalization layer correctly:
 *   - Migrates legacy handlers to canonical state/hooks shapes
 *   - Rejects mixed legacy + canonical definitions with different values
 *   - Allows identical legacy + canonical (no-op migration)
 *   - Rejects top-level legacy aliases (onCreate, onJoin, etc.)
 */
import { describe, it, expect } from 'vitest';
import { materializeConfig } from '@flarebase/shared';

// ─── 1. Legacy → Canonical Auto-Migration ───

describe('Room config normalization — legacy auto-migration', () => {
  it('handlers.actions migrates to state.actions', () => {
    const handler = () => ({ done: true });
    const config = materializeConfig({
      room: {
        public: true,
        handlers: {
          actions: { DO_THING: handler },
        },
      },
    });
    expect(config.room!.state!.actions!.DO_THING).toBe(handler);
  });

  it('handlers.timers migrates to state.timers', () => {
    const handler = () => {};
    const config = materializeConfig({
      room: {
        public: true,
        handlers: {
          timers: { TICK: handler },
        },
      },
    });
    expect(config.room!.state!.timers!.TICK).toBe(handler);
  });

  it('handlers.lifecycle migrates to hooks.lifecycle', () => {
    const handler = () => {};
    const config = materializeConfig({
      room: {
        public: true,
        handlers: {
          lifecycle: { onCreate: handler },
        },
      },
    });
    expect(config.room!.hooks!.lifecycle!.onCreate).toBe(handler);
  });

  it('migrates all three handler groups at once', () => {
    const actionHandler = () => ({});
    const timerHandler = () => {};
    const lifecycleHandler = () => {};
    const config = materializeConfig({
      room: {
        public: true,
        handlers: {
          actions: { MOVE: actionHandler },
          timers: { TURN: timerHandler },
          lifecycle: { onJoin: lifecycleHandler },
        },
      },
    });
    expect(config.room!.state!.actions!.MOVE).toBe(actionHandler);
    expect(config.room!.state!.timers!.TURN).toBe(timerHandler);
    expect(config.room!.hooks!.lifecycle!.onJoin).toBe(lifecycleHandler);
  });
});

// ─── 2. Canonical-Only (No Migration Needed) ───

describe('Room config normalization — canonical only', () => {
  it('state.actions without handlers passes through unchanged', () => {
    const handler = () => ({});
    const config = materializeConfig({
      room: {
        public: true,
        state: { actions: { MOVE: handler } },
      },
    });
    expect(config.room!.state!.actions!.MOVE).toBe(handler);
  });

  it('hooks.lifecycle without handlers passes through unchanged', () => {
    const handler = () => {};
    const config = materializeConfig({
      room: {
        public: true,
        hooks: { lifecycle: { onCreate: handler } },
      },
    });
    expect(config.room!.hooks!.lifecycle!.onCreate).toBe(handler);
  });
});

// ─── 3. Mixed Conflict Rejection ───

describe('Room config normalization — conflict rejection', () => {
  it('throws when handlers.actions and state.actions differ', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          handlers: { actions: { A: () => ({}) } },
          state: { actions: { B: () => ({}) } },
        },
      }),
    ).toThrow('cannot define both handlers.actions and state.actions');
  });

  it('throws when handlers.timers and state.timers differ', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          handlers: { timers: { T1: () => {} } },
          state: { timers: { T2: () => {} } },
        },
      }),
    ).toThrow('cannot define both handlers.timers and state.timers');
  });

  it('throws when handlers.lifecycle and hooks.lifecycle differ', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          handlers: { lifecycle: { onCreate: () => {} } },
          hooks: { lifecycle: { onJoin: () => {} } },
        },
      }),
    ).toThrow('cannot define both handlers.lifecycle and hooks.lifecycle');
  });

  it('allows identical references in both handlers and canonical (no-op)', () => {
    const handler = () => ({});
    const actions = { MOVE: handler };
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          handlers: { actions },
          state: { actions },
        },
      }),
    ).not.toThrow();
  });
});

// ─── 4. Legacy Alias Rejection ───

describe('Room config normalization — legacy alias rejection', () => {
  it('rejects top-level room.onCreate', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          onCreate: () => {},
        } as any,
      }),
    ).toThrow('Legacy config syntax');
  });

  it('rejects top-level room.onJoin', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          onJoin: () => {},
        } as any,
      }),
    ).toThrow('Legacy config syntax');
  });

  it('rejects top-level room.mode', () => {
    expect(() =>
      materializeConfig({
        room: {
          public: true,
          mode: 'authoritative',
        } as any,
      }),
    ).toThrow('Legacy config syntax');
  });
});

describe('Single room configuration', () => {
  it('rejects the old namespace map, including when a new config is present', () => {
    expect(() => materializeConfig({ rooms: { game: {} } } as never)).toThrow(/Legacy config syntax.+rooms.+configure one room/i);
    expect(() => materializeConfig({ room: {}, rooms: { game: {} } } as never)).toThrow(/Legacy config syntax.+rooms/i);
  });

  it('rejects a non-object room configuration', () => {
    expect(() => materializeConfig({ room: [] } as never)).toThrow('room must be a room configuration object');
  });
});
