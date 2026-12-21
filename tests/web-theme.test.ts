import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initUiTheme, readTheme, readUiTheme, setUiTheme } from '../src/web/client/lib/theme.js';

describe('browser theme preference', () => {
  let dataset: Record<string, string>;
  let stored: Map<string, string>;
  let classes: Set<string>;

  beforeEach(() => {
    dataset = {};
    stored = new Map();
    classes = new Set();
    vi.stubGlobal('document', {
      documentElement: {
        dataset,
        classList: {
          remove: (...values: string[]) =>
            values.forEach((value) => {
              classes.delete(value);
            }),
        },
        matches: (selector: string) =>
          selector.includes('dark')
            ? dataset['theme'] === 'dark' || classes.has('dark')
            : dataset['theme'] === 'light' || classes.has('light'),
      },
    });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('defaults to the system and restores a saved light or dark preference', () => {
    initUiTheme();
    expect(readUiTheme()).toBe('system');
    expect(readTheme()).toBe('dark');
    for (const theme of ['light', 'dark'] as const) {
      setUiTheme(theme);
      expect(readTheme()).toBe(theme);
      expect(stored.get('local-openfinance.ui-theme')).toBe(theme);
      delete dataset['theme'];
      initUiTheme();
      expect(readUiTheme()).toBe(theme);
    }
  });

  it('clears explicit overrides when returning to the system preference', () => {
    classes.add('dark');
    setUiTheme('light');
    expect(classes.size).toBe(0);
    expect(readTheme()).toBe('light');
    setUiTheme('system');
    expect(dataset['theme']).toBeUndefined();
    expect(readUiTheme()).toBe('system');
    expect(readTheme()).toBe('dark');
    expect(stored.get('local-openfinance.ui-theme')).toBe('system');
  });

  it('ignores invalid saved values and works when storage is blocked', () => {
    stored.set('local-openfinance.ui-theme', 'invalid');
    initUiTheme();
    expect(readUiTheme()).toBe('system');
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => initUiTheme()).not.toThrow();
    setUiTheme('light');
    expect(readTheme()).toBe('light');
  });
});
