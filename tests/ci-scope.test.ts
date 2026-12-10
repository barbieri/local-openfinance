import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('CI scope', () => {
  it.each([
    ['README.md\0specs/web-app.md\0', false],
    ['specs/nested/reference.md\0', false],
    ['README.md\0src/web/client/App.tsx\0', true],
    ['src/llm/prompts/report.md\0', true],
    ['AGENTS.md\0', true],
    ['skills/local-openfinance-analysis/SKILL.md\0', true],
    ['.github/workflows/qa.yml\0', true],
    ['pnpm-lock.yaml\0', true],
    ['tests/ci-scope.test.ts\0', true],
    ['', true],
    ['README.md', true],
    ['specs/../../src/report.md\0', true],
    ['README.md\0\0', true],
  ])('classifies %j with full QA = %s', (input, required) => {
    const output = execFileSync(process.execPath, ['scripts/ci-scope.mjs'], {
      input,
      encoding: 'utf8',
    });
    expect(output).toBe(`qa_required=${required}\n`);
  });
});
