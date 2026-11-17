import { isSupportedReportHref } from './report-links.js';

const LINK_FIELDS = new Set(['href', 'permalink', 'periodHref']);

export function collectReportEvidenceLinks(
  value: unknown,
  links: Set<string>,
  publicBaseUrl?: string,
): void {
  if (Array.isArray(value)) {
    for (const item of value) collectReportEvidenceLinks(item, links, publicBaseUrl);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, field] of Object.entries(value)) {
    if (
      LINK_FIELDS.has(key) &&
      typeof field === 'string' &&
      isSupportedReportHref(field, publicBaseUrl)
    ) {
      addEvidenceLink(field, links, publicBaseUrl);
    } else {
      collectReportEvidenceLinks(field, links, publicBaseUrl);
    }
  }
}

function addEvidenceLink(href: string, links: Set<string>, publicBaseUrl?: string): void {
  links.add(href);
  if (href.startsWith('#') && publicBaseUrl)
    links.add(`${publicBaseUrl.replace(/\/+$/u, '')}/${href}`);
  if (!href.startsWith('#')) links.add(new URL(href).hash);
}
