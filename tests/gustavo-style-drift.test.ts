import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import canonical from './fixtures/gustavo-style-tokens.json' with { type: 'json' };

const hexValues = (value: string): string[] =>
  [...value.matchAll(/#[0-9a-fA-F]{6}/g)].map((match) => match[0].toLowerCase()).sort();

describe('pinned Gustavo Style contract', () => {
  it('keeps browser tokens aligned with the independently exported design snapshot', () => {
    const committed = hexValues(readFileSync('src/web/client/gustavo-style.css', 'utf8'));
    expect(committed).toEqual(canonical.browser);
  });

  it('keeps chart families aligned with the independently exported design snapshot', () => {
    const committed = hexValues(readFileSync('src/intelligence/gustavo-style.ts', 'utf8'));
    expect(committed).toEqual(canonical.charts);
  });
});
