import { readFieldString, readRecord } from '../openfinance/money.js';

export function duplicateInstallmentIdentity(
  raw: Record<string, unknown>,
  description: string | null,
) {
  const metadata = readRecord(raw['creditCardMetadata']) ?? {};
  const suffix = /(?:^|\D)(\d{1,2})\s*\/\s*(\d{1,2})\s*$/u.exec(description ?? '');
  const number = installmentInteger(metadata['installmentNumber'] ?? suffix?.[1]);
  const total = installmentInteger(metadata['totalInstallments'] ?? suffix?.[2]);
  return {
    number,
    total,
    card: readFieldString(metadata, 'cardNumber'),
    bill: readFieldString(metadata, 'billId'),
    purchaseDate: readFieldString(metadata, 'purchaseDate'),
    hasEvidence:
      metadata['installmentNumber'] != null ||
      metadata['totalInstallments'] != null ||
      suffix !== null,
  };
}

export function compareDuplicateInstallments(
  rawA: Record<string, unknown>,
  rawB: Record<string, unknown>,
  descriptionA: string | null,
  descriptionB: string | null,
): { conflict: boolean; automaticEligible: boolean; matchingPurchaseInstallment: boolean } {
  const a = duplicateInstallmentIdentity(rawA, descriptionA);
  const b = duplicateInstallmentIdentity(rawB, descriptionB);
  const conflict = (['number', 'total', 'card', 'bill', 'purchaseDate'] as const).some(
    (field) => a[field] !== null && b[field] !== null && a[field] !== b[field],
  );
  const complete = (value: typeof a) =>
    value.number !== null &&
    value.total !== null &&
    value.number > 0 &&
    value.total >= value.number &&
    value.card !== null;
  const automaticEligible =
    !conflict && ((!a.hasEvidence && !b.hasEvidence) || (complete(a) && complete(b)));
  return {
    conflict,
    automaticEligible,
    matchingPurchaseInstallment:
      automaticEligible &&
      a.hasEvidence &&
      b.hasEvidence &&
      validPurchaseTimestamp(a.purchaseDate) &&
      a.purchaseDate === b.purchaseDate,
  };
}

function installmentInteger(value: unknown): number | null {
  if (typeof value === 'string' && /^\d+$/u.test(value.trim())) {
    return installmentInteger(Number(value.trim()));
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function validPurchaseTimestamp(value: string | null): boolean {
  if (value === null || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value))
    return false;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return false;
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  return new Date(instant).toISOString() === canonical;
}
