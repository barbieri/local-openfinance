import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectLocale, i18n, setUiLocale } from '../src/web/client/lib/i18n.js';

const key = 'local-openfinance.ui-locale';

describe('persistent UI language', () => {
  let local: Map<string, string>;
  let session: Map<string, string>;

  beforeEach(() => {
    local = new Map();
    session = new Map();
    vi.stubGlobal('navigator', { language: 'en-US' });
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => local.get(name) ?? null,
      setItem: (name: string, value: string) => local.set(name, value),
    });
    vi.stubGlobal('sessionStorage', {
      getItem: (name: string) => session.get(name) ?? null,
      removeItem: (name: string) => session.delete(name),
    });
    vi.spyOn(i18n, 'changeLanguage').mockResolvedValue(i18n.t);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('saves the selected language and restores it without a browser session', () => {
    setUiLocale('pt-BR');
    expect(i18n.changeLanguage).toHaveBeenCalledWith('pt-BR');
    expect(local.get(key)).toBe('pt-BR');
    session.clear();
    expect(detectLocale()).toBe('pt-BR');
  });

  it('migrates an existing session choice without overriding a persistent choice', () => {
    session.set(key, 'pt-BR');
    expect(detectLocale()).toBe('pt-BR');
    expect(local.get(key)).toBe('pt-BR');
    expect(session.has(key)).toBe(false);
    session.set(key, 'pt-BR');
    local.set(key, 'en-US');
    expect(detectLocale()).toBe('en-US');
  });

  it('falls back to the browser language for missing or invalid preferences', () => {
    vi.stubGlobal('navigator', { language: 'pt-BR' });
    expect(detectLocale()).toBe('pt-BR');
    local.set(key, 'not-a-supported-locale');
    session.set(key, 'also-invalid');
    expect(detectLocale()).toBe('pt-BR');
  });

  it('still switches language and detects the browser locale when storage is blocked', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(() => setUiLocale('pt-BR')).not.toThrow();
    expect(i18n.changeLanguage).toHaveBeenCalledWith('pt-BR');
    expect(detectLocale()).toBe('en-US');
  });
});
