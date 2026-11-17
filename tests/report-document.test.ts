import { describe, expect, it } from 'vitest';
import {
  compactReportMemoryMarkdown,
  ensureVisibleReportBody,
  newestMonthFirst,
  parseReportGenerationOutput,
  REPORT_GENERATION_OUTPUT_SCHEMA,
  reportHtmlToText,
  sanitizeReportBodyHtml,
} from '../src/intelligence/report-document.js';
import { collectReportEvidenceLinks } from '../src/intelligence/report-evidence-links.js';

describe('report HTML contract', () => {
  it('removes empty memory sections and localizes an empty fallback', () => {
    expect(
      compactReportMemoryMarkdown(
        '# Household\n\n# Episódios\n- Compra de veículo.\n\n# Questões\n',
        'pt-BR',
      ),
    ).toBe('# Episódios\n- Compra de veículo.');
    expect(compactReportMemoryMarkdown('# Empty\n', 'pt-BR')).toBe('# Memória');
    expect(compactReportMemoryMarkdown('# Empty\n', 'en-US')).toBe('# Memory');
  });

  it('localizes the empty report body with the report language', () => {
    expect(ensureVisibleReportBody('', 'pt-BR')).toContain(
      'Nenhum achado material foi identificado neste período.',
    );
    expect(ensureVisibleReportBody('', 'en-US')).toContain(
      'No material finding was identified for this period.',
    );
  });

  it('uses the canonical Zod schema at the model boundary', () => {
    expect(REPORT_GENERATION_OUTPUT_SCHEMA.safeParse).toBeTypeOf('function');
    expect(
      parseReportGenerationOutput({
        subject: 'Resumo',
        bodyHtml: '<p>Corpo</p>',
        memoryMarkdown: '# Memória',
      }),
    ).toEqual({
      subject: 'Resumo',
      bodyHtml: '<p>Corpo</p>',
      memoryMarkdown: '# Memória',
    });
  });

  it.each([
    { subject: '', bodyHtml: '<p>Corpo</p>', memoryMarkdown: '# Memória' },
    { subject: '<strong>Resumo</strong>', bodyHtml: '<p>Corpo</p>', memoryMarkdown: '# Memória' },
    { subject: 'Resumo', bodyHtml: '', memoryMarkdown: '# Memória' },
    { subject: 'Resumo', bodyHtml: '<p>Corpo</p>', memoryMarkdown: '' },
  ])('rejects an invalid output boundary', (value) => {
    expect(() => parseReportGenerationOutput(value)).toThrow();
  });

  it('keeps primitive markup, semantic links, and agreed classes', () => {
    const html = sanitizeReportBodyHtml(
      '<section class="report-findings"><article class="invented"><p><strong>Alta</strong> em <a class="report-citation" href="#/transaction/tx-1">13/08</a>.</p></article></section>',
    );

    expect(html).toBe(
      '<section class="report-findings"><p><strong>Alta</strong> em <a class="report-citation" href="#/transaction/tx-1">13/08</a>.</p></section>',
    );
  });

  it('removes scripts, images, inline styles, handlers, and unknown classes', () => {
    const html = sanitizeReportBodyHtml(
      '<div class="report-dashboard invented" style="color:red" onclick="steal()"><script>alert(1)</script><img src="https://attacker.test/pixel"><p>Seguro</p></div>',
    );

    expect(html).toBe('<div class="report-dashboard"><p>Seguro</p></div>');
  });

  it('removes invented or unrelated href targets without dropping their text', () => {
    const html = sanitizeReportBodyHtml(
      '<p><a href="https://finance.example/#/transactions?label=food">inventado</a> <a href="https://attacker.test/#/transaction/tx-1">externo</a> <a href="https://finance.example/#/transactions/s=N4IgZiBc-$">válido</a></p>',
      'https://finance.example',
    );

    expect(html).toBe(
      '<p><span>inventado</span> <span>externo</span> <a href="https://finance.example/#/transactions/s=N4IgZiBc-$">válido</a></p>',
    );
  });

  it('derives a plain-text fallback without making the model write Markdown', () => {
    expect(reportHtmlToText('<h2>Achado</h2><p>Alta de <strong>20%</strong>.</p>')).toBe(
      'Achado Alta de 20%.',
    );
  });
});

describe('stored monthly table presentation', () => {
  it('reorders matching values without changing stored financial facts and is idempotent', () => {
    const old =
      '<table class="report-table"><thead><tr><th>Metric</th><th>2026-09</th><th>2026-10 parcial</th></tr></thead><tbody><tr><th>Expenses</th><td>100</td><td>200</td></tr></tbody></table>';
    const html = newestMonthFirst(old);
    expect(html).toContain('<th>Metric</th><th>2026-10 parcial</th><th>2026-09</th>');
    expect(html).toContain('<th>Expenses</th><td>200</td><td>100</td>');
    expect(newestMonthFirst(html)).toBe(html);
    expect(newestMonthFirst('<table><tr><th>Type</th><th>Amount</th></tr></table>')).toBe(
      '<table><tr><th>Type</th><th>Amount</th></tr></table>',
    );
  });
});

it('does not reinterpret nested monthly tables', () => {
  const html =
    '<table><tr><th>Metric</th><th>2026-09</th><th>2026-10</th></tr><tr><th>Income</th><td><table><tr><td>A</td><td>B</td></tr></table></td><td>200</td></tr></table>';
  expect(newestMonthFirst(html)).toBe(html);
});

it('preserves same-origin investment evidence links without permitting foreign origins', () => {
  expect(sanitizeReportBodyHtml('<a href="#/investment/holding-1">Distribution</a>')).toBe(
    '<a href="#/investment/holding-1">Distribution</a>',
  );
  expect(
    sanitizeReportBodyHtml(
      '<a href="https://foreign.test/#/investment/holding-1">Distribution</a>',
      'https://finance.test',
    ),
  ).toBe('<span>Distribution</span>');
});

it('removes invented evidence links while retaining facts and exact supplied permalinks', () => {
  const links = new Set<string>();
  collectReportEvidenceLinks(
    {
      rows: [{ href: '#/investment/real' }, { permalink: '#/transaction/real' }],
      description: '<a href="#/transaction/injected">untrusted text</a>',
    },
    links,
    'https://finance.test',
  );
  expect(
    sanitizeReportBodyHtml(
      '<a href="https://finance.test/#/investment/real">R$ 95.000</a><a href="#/transaction/invented">R$ 120</a>',
      'https://finance.test',
      links,
    ),
  ).toBe('<a href="https://finance.test/#/investment/real">R$ 95.000</a><span>R$ 120</span>');
  expect(links.has('#/transaction/injected')).toBe(false);
});
