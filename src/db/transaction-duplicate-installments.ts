import { readFieldString, readRecord } from '../openfinance/money.js';
import { parseCreditCardInstallmentMetadata } from '../openfinance/transaction-merchant.js';

function identity(raw: Record<string, unknown>, description: string | null) {
  const parsed = parseCreditCardInstallmentMetadata(raw);
  const suffix = /(?:^|\D)(\d{1,2})\s*\/\s*(\d{1,2})\s*$/u.exec(description ?? '');
  const number = parsed.installmentNumber ?? (suffix?.[1] ? Number(suffix[1]) : null);
  const total = parsed.totalInstallments ?? (suffix?.[2] ? Number(suffix[2]) : null);
  const metadata = readRecord(raw['creditCardMetadata']) ?? {};
  return {
    number,
    total,
    card: readFieldString(metadata, 'cardNumber'),
    bill: readFieldString(metadata, 'billId'),
    hasEvidence: (number ?? 0) > 0 || (total ?? 0) > 1,
  };
}

export function compareDuplicateInstallments(
  rawA: Record<string, unknown>,
  rawB: Record<string, unknown>,
  descriptionA: string | null,
  descriptionB: string | null,
): { conflict: boolean; automaticEligible: boolean } {
  const a = identity(rawA, descriptionA);
  const b = identity(rawB, descriptionB);
  if (!a.hasEvidence && !b.hasEvidence) return { conflict: false, automaticEligible: true };
  const conflict = (['number', 'total', 'card', 'bill'] as const).some(
    (field) => a[field] !== null && b[field] !== null && a[field] !== b[field],
  );
  const complete = (value: typeof a) =>
    value.number !== null &&
    value.total !== null &&
    value.number > 0 &&
    value.total >= value.number &&
    value.card !== null;
  return {
    conflict,
    automaticEligible: !conflict && complete(a) && complete(b),
  };
}
