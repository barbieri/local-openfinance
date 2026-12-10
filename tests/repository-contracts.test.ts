import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prerelease, satisfies, subset } from 'semver';
import { describe, expect, it } from 'vitest';
import biome from '../biome.json' with { type: 'json' };
import manifest from '../package.json' with { type: 'json' };

describe('repository contracts', () => {
  it('keeps exact runtime and package-manager pins aligned with supported engines', () => {
    const node = readFileSync('.nvmrc', 'utf8').trim();
    expect(prerelease(node)).toBeNull();
    expect(satisfies(node, '>=26.0.0')).toBe(true);
    expect(satisfies(node, manifest.engines.node)).toBe(true);
    expect(subset(manifest.engines.node, '>=26.0.0')).toBe(true);
    expect(manifest.packageManager).toMatch(/^pnpm@/);
    const pnpm = manifest.packageManager.slice('pnpm@'.length);
    expect(prerelease(pnpm)).toBeNull();
    expect(satisfies(pnpm, manifest.engines.pnpm)).toBe(true);
    expect(subset(manifest.engines.pnpm, '>=12.0.0')).toBe(true);
  });

  it('keeps the Biome schema aligned with its declared version', () => {
    const version = manifest.devDependencies['@biomejs/biome'].replace(/^\^/, '');
    expect(biome.$schema).toBe(`https://biomejs.dev/schemas/${version}/schema.json`);
  });

  it('retains the five QA gates and native SQLite policy', () => {
    const [runner, ...gates] = manifest.scripts.qa.split(' ');
    expect(runner).toBe('run-p');
    expect(new Set(gates)).toEqual(new Set(['check', 'build', 'test', 'typecheck', 'doctor']));
    const dependencies = Object.keys(manifest.dependencies);
    expect(dependencies).not.toContain('better-sqlite3');
    expect(dependencies).not.toContain('sqlite3');
  });

  it('makes the pre-commit hook run QA and propagate its failure', () => {
    const directory = mkdtempSync(join(tmpdir(), 'precommit-contract-'));
    const log = join(directory, 'arguments');
    try {
      writeFileSync(
        join(directory, 'pnpm'),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$QA_PROBE"\nexit 23\n',
        { mode: 0o755 },
      );
      const result = spawnSync('sh', ['.husky/pre-commit'], {
        env: { ...process.env, PATH: `${directory}:${process.env['PATH'] ?? ''}`, QA_PROBE: log },
        encoding: 'utf8',
      });
      expect(result.status).toBe(23);
      expect(readFileSync(log, 'utf8')).toBe('run\nqa\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
