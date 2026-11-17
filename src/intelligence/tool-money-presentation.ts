import { formatMoney } from './report-analysis-helpers.js';

// Keep arithmetic in integer cents internally; models receive display money, not ambiguous integers.
export function presentToolMoney(value: unknown, language: string, currency: string): unknown {
  if (Array.isArray(value)) return value.map((item) => presentToolMoney(item, language, currency));
  if (typeof value !== 'object' || value === null) return value;
  const effectiveCurrency =
    'currency' in value && typeof value.currency === 'string' ? value.currency : currency;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (
        (key === 'categoryTotals' || key === 'labelTotals') &&
        typeof field === 'object' &&
        field !== null
      ) {
        return [
          key,
          Object.fromEntries(
            Object.entries(field).map(([id, cents]) => [
              id,
              typeof cents === 'number' ? formatMoney(cents, language, effectiveCurrency) : cents,
            ]),
          ),
        ];
      }
      const moneyKey = monetaryFieldName(key);
      if (moneyKey && (typeof field === 'number' || field === null)) {
        return [moneyKey, field === null ? null : formatMoney(field, language, effectiveCurrency)];
      }
      if (key === 'moneyUnit')
        return [
          key,
          'Monetary amounts are locale-formatted currency strings, already converted from integer cents. Copy those values; do not divide or multiply them by 100. Numeric ratios, quantities and counts are not money.',
        ];
      return [key, presentToolMoney(field, language, effectiveCurrency)];
    }),
  );
}

function monetaryFieldName(key: string): string | null {
  if (key === 'cents') return 'amount';
  if (key === 'balance') return 'balanceAmount';
  if (key.endsWith('Cents')) {
    const stem = key.slice(0, -5);
    return /amount$/iu.test(stem) ? stem : `${stem}Amount`;
  }
  if (key.endsWith('_cents')) {
    const stem = key.slice(0, -6);
    return stem.endsWith('_amount') ? stem : `${stem}_amount`;
  }
  return null;
}
