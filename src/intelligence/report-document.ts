import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { localText } from '../utils/locale-text.js';
import { REPORT_HTML_CLASSES, REPORT_HTML_TAGS } from './report-html-contract.js';
import { isSupportedReportHref } from './report-links.js';

export { REPORT_HTML_CLASSES } from './report-html-contract.js';

const reportGenerationOutputSchema = z.strictObject({
  subject: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((value) => !/<[^>]+>/u.test(value), 'Subject must be plain text'),
  bodyHtml: z.string().trim().min(1).max(50_000),
  memoryMarkdown: z.string().trim().min(1).max(50_000),
});

export type ReportGenerationOutput = z.infer<typeof reportGenerationOutputSchema>;

export const REPORT_GENERATION_OUTPUT_SCHEMA = reportGenerationOutputSchema;

export function parseReportGenerationOutput(value: unknown): ReportGenerationOutput {
  return reportGenerationOutputSchema.parse(value);
}

export function sanitizeReportBodyHtml(
  value: string,
  publicBaseUrl?: string,
  evidenceLinks?: ReadonlySet<string>,
): string {
  return sanitizeHtml(value, {
    allowedTags: [...REPORT_HTML_TAGS],
    allowedAttributes: {
      '*': ['class'],
      a: ['href'],
    },
    allowedClasses: {
      '*': [...REPORT_HTML_CLASSES],
    },
    allowedSchemes: ['http', 'https'],
    allowProtocolRelative: false,
    allowedSchemesAppliedToAttributes: ['href'],
    transformTags: {
      a: (_tagName, attribs) =>
        isSupportedReportHref(attribs['href'], publicBaseUrl) &&
        (evidenceLinks === undefined || evidenceLinks.has(attribs['href'] ?? ''))
          ? { tagName: 'a', attribs }
          : { tagName: 'span', attribs: {} },
    },
  }).trim();
}

export function reportHtmlToText(value: string): string {
  const separated = value.replaceAll(/<\/(?:div|h2|h3|li|p|section|table|tr)>/giu, ' ');
  return sanitizeHtml(separated, {
    allowedTags: [],
    allowedAttributes: {},
    textFilter: (text) => text.replaceAll(/\s+/gu, ' '),
  })
    .replaceAll(/\s+/gu, ' ')
    .trim();
}

export function ensureVisibleReportBody(value: string, language: string): string {
  if (reportHtmlToText(value).length > 0) return value;

  const status = localText(language, 'reports.emptyFinding');
  return (
    '<div class="report-dashboard"><div class="report-findings"><p class="report-note">' +
    status +
    '</p></div></div>'
  );
}

export function compactReportMemoryMarkdown(value: string, language: string): string {
  const sections = value
    .trim()
    .split(/(?=^#{1,6}\s)/gmu)
    .map((section) => section.trim())
    .filter((section) => {
      const [firstLine, ...content] = section.split(/\r?\n/u);
      return !/^#{1,6}\s/u.test(firstLine ?? '') || content.some((line) => line.trim().length > 0);
    });
  if (sections.length > 0) return sections.join('\n\n');
  return localText(language, 'reports.memoryHeading');
}

// Stored reports retain their original facts. Only reorder complete month-column tables.
export function newestMonthFirst(html: string): string {
  return html.replaceAll(/<table\b[^>]*>[\s\S]*?<\/table>/giu, (table) => {
    if ((table.match(/<table\b/giu) ?? []).length > 1) return table;
    const rows = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/giu)];
    const header = rows[0]?.[1];
    if (!header) return table;
    const cells = [...header.matchAll(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/giu)].map(
      (match) => match[0],
    );
    const months = cells.slice(1).map((cell) =>
      reportHtmlToText(cell)
        .match(/^\d{4}-\d{2}(?:\s|$)/u)?.[0]
        .trim(),
    );
    if (
      months.length < 2 ||
      months.some((month) => !month) ||
      new Set(months).size !== months.length
    )
      return table;
    const order = months
      .map((month, index) => ({ month: month ?? '', index: index + 1 }))
      .sort((a, b) => b.month.localeCompare(a.month));
    const parsed = rows.map((row) =>
      [...(row[1] ?? '').matchAll(/<(?:th|td)\b[^>]*>[\s\S]*?<\/(?:th|td)>/giu)].map(
        (match) => match[0],
      ),
    );
    if (
      parsed.some(
        (row) =>
          row.length !== cells.length || row.some((cell) => /\b(?:colspan|rowspan)=/iu.test(cell)),
      )
    )
      return table;
    let index = 0;
    return table.replaceAll(
      /(<tr\b[^>]*>)[\s\S]*?(<\/tr>)/giu,
      (_row, open: string, close: string) => {
        const row = parsed[index++] ?? [];
        return (
          open +
          (row[0] ?? '') +
          order.map(({ index: cellIndex }) => row[cellIndex] ?? '').join('') +
          close
        );
      },
    );
  });
}
