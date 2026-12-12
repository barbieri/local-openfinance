import { describe, expect, it } from 'vitest';
import { compareDuplicateInstallments } from '../src/db/transaction-duplicate-installments.js';
import { compareDuplicateTransactions } from '../src/db/transaction-duplicate-likeness.js';

const raw = (installmentNumber: number, billId = 'bill') => ({
  providerId: 'same',
  creditCardMetadata: { installmentNumber, totalInstallments: 2, cardNumber: '1234', billId },
});
describe('duplicate installment identity', () => {
  it('rejects different installments even with the same provider reference, value and timestamp', () => {
    const row = {
      account_id: 'account',
      description: 'PHARMACY',
      occurred_at: '2025-10-20T12:00:00.000Z',
      status: 'POSTED',
      amount_in_account_currency_cents: 10000,
    };
    const result = compareDuplicateTransactions(
      { ...row, raw_json: JSON.stringify(raw(1)) },
      { ...row, raw_json: JSON.stringify(raw(2)) },
    );
    expect(result).toMatchObject({
      installmentConflict: true,
      likeness: 0,
      sharedProviderReference: true,
    });
  });
  it('recognizes sparse description suffixes without metadata', () => {
    expect(compareDuplicateInstallments({}, {}, 'PHARMACY01/02', 'PHARMACY02/02')).toEqual({
      conflict: true,
      automaticEligible: false,
      matchingPurchaseInstallment: false,
    });
  });
  it('requires complete matching installment and card identity before automatic resolution', () => {
    expect(compareDuplicateInstallments({}, raw(1), 'PHARMACY', 'PHARMACY')).toEqual({
      conflict: false,
      automaticEligible: false,
      matchingPurchaseInstallment: false,
    });
    expect(compareDuplicateInstallments(raw(1), raw(1), 'PHARMACY', 'PHARMACY')).toEqual({
      conflict: false,
      automaticEligible: true,
      matchingPurchaseInstallment: false,
    });
    expect(
      compareDuplicateInstallments(raw(1), raw(1, 'different'), 'PHARMACY', 'PHARMACY'),
    ).toEqual({
      conflict: true,
      automaticEligible: false,
      matchingPurchaseInstallment: false,
    });
    expect(
      compareDuplicateInstallments(
        raw(1),
        { ...raw(1), creditCardMetadata: { ...raw(1).creditCardMetadata, cardNumber: '9999' } },
        'PHARMACY',
        'PHARMACY',
      ),
    ).toEqual({ conflict: true, automaticEligible: false, matchingPurchaseInstallment: false });
  });
});
