import { describe, expect, it } from 'vitest';
import {
  type BankCashEvidence,
  buildRedemptionTransferCandidates,
  type LinkedBankTransfer,
} from '../src/intelligence/redemption-transfer-context.js';

const cash: BankCashEvidence = {
  id: 'redeem1',
  accountId: 'a',
  account: 'Source',
  date: '2026-10-29',
  amountCents: 600000,
  currency: 'BRL',
  status: 'POSTED',
  href: '#/transaction/redeem1',
};
const source: LinkedBankTransfer = {
  ...cash,
  id: 'out',
  date: '2026-10-30',
  amountCents: -990000,
  groupId: 'group',
  kind: 'investment_funding',
  href: '#/transaction/out',
};

describe('redemption cash and transfer context', () => {
  it('aggregates multiple cash settlements and compares one linked outflow, not both legs', () => {
    const result = buildRedemptionTransferCandidates(
      [
        cash,
        { ...cash, id: 'redeem2', amountCents: 400000, href: '#/transaction/redeem2' },
        { ...cash, id: 'pending', amountCents: 9000000, status: 'PENDING' },
      ],
      [
        source,
        {
          ...source,
          id: 'in',
          accountId: 'b',
          account: 'Destination',
          amountCents: 990000,
          href: '#/transaction/in',
        },
      ],
      'pt-BR',
    );
    expect(result).toMatchObject([
      {
        sourceAccount: 'Source',
        redemptionCount: 2,
        redemptionCents: 1000000,
        transferCents: 990000,
        differenceCents: 10000,
        transferShare: '99%',
        destination: { account: 'Destination' },
        redemptionEvidence: [{ id: 'redeem1' }, { id: 'redeem2' }],
      },
    ]);
    expect(result).toHaveLength(1);
  });

  it('does not connect another account, currency, pending outflow, or reversed/distant dates', () => {
    const matching = { ...source, amountCents: -600000 };
    expect(
      buildRedemptionTransferCandidates(
        [cash],
        [
          { ...matching, id: 'other-account', accountId: 'different' },
          { ...matching, id: 'other-currency', currency: 'USD' },
          { ...matching, id: 'pending-transfer', status: 'PENDING' },
          { ...matching, id: 'before', date: '2026-10-28' },
          { ...matching, id: 'late', date: '2026-11-02' },
        ],
        'pt-BR',
      ),
    ).toEqual([]);
  });
});
