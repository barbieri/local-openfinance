import sanitizeHtml from 'sanitize-html';
import { LIGHT_TOKENS } from './gustavo-style.js';

const CELL_STYLE = `border:1px solid ${LIGHT_TOKENS['border-strong']};padding:8px;font-variant-numeric:tabular-nums;vertical-align:top;`;
const TAG_STYLES: Readonly<Record<string, string>> = {
  table: 'width:100%;border-collapse:collapse;font-size:14px;',
  th: `${CELL_STYLE}background-color:${LIGHT_TOKENS['accent-soft']};font-weight:500;text-align:left;`,
  td: `${CELL_STYLE}text-align:left;`,
  a: `color:${LIGHT_TOKENS.accent};text-decoration:underline;`,
};
const CLASS_STYLES: Readonly<Record<string, string>> = {
  'report-dashboard': `color:${LIGHT_TOKENS.text};background-color:${LIGHT_TOKENS.surface};font:400 15px/1.5 Arial,sans-serif;`,
  'report-metric': `border:1px solid ${LIGHT_TOKENS.border};padding:18px;margin-bottom:16px;`,
  'report-metric-value': 'font-size:28px;font-weight:500;',
  'report-metric-label': `color:${LIGHT_TOKENS['text-muted']};font-size:13px;`,
  'report-evidence': `color:${LIGHT_TOKENS['text-muted']};font-size:13px;`,
  'report-note': `color:${LIGHT_TOKENS['text-muted']};font-size:13px;`,
  'report-metric-delta': `color:${LIGHT_TOKENS['text-muted']};font-size:13px;`,
  'report-finding': `padding:16px;margin-bottom:16px;border-left:4px solid ${LIGHT_TOKENS['border-strong']};`,
  'report-finding-attention': `border-color:${LIGHT_TOKENS.warning};background-color:${LIGHT_TOKENS['warning-bg']};color:${LIGHT_TOKENS.warning};`,
  'report-finding-positive': `border-color:${LIGHT_TOKENS.success};background-color:${LIGHT_TOKENS['success-bg']};color:${LIGHT_TOKENS.success};`,
  'report-table-value': 'text-align:right;white-space:nowrap;',
  'report-table-positive': `color:${LIGHT_TOKENS.positive};`,
  'report-table-negative': `color:${LIGHT_TOKENS.negative};`,
  'report-table-section': `background-color:${LIGHT_TOKENS['accent-soft']};font-weight:500;`,
};

// Inline trusted presentation only after report sanitization, never model-authored CSS.
export function inlineEmailPresentation(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: false,
    allowedSchemes: ['http', 'https', 'mailto', 'cid'],
    allowedAttributes: false,
    allowVulnerableTags: true,
    parseStyleAttributes: false,
    transformTags: {
      '*': (tagName, attributes) => {
        const classes = (attributes['class'] ?? '').split(/\s+/u);
        const style = [
          TAG_STYLES[tagName] ?? '',
          ...classes.map((name) => CLASS_STYLES[name] ?? ''),
          attributes['style'] ?? '',
        ].join('');
        return { tagName, attribs: { ...attributes, ...(style ? { style } : {}) } };
      },
    },
  }).replaceAll(
    /var\(--([a-z-]+)\)/gu,
    (value: string, name: string) =>
      Object.entries(LIGHT_TOKENS).find(([key]) => key === name)?.[1] ?? value,
  );
}
