import { describe, expect, it } from 'vitest';
import { presentToolMoney } from '../src/intelligence/tool-money-presentation.js';

describe('model tool money presentation', () => {
  it('eliminates ambiguous minor-unit integers while preserving counts and per-row currency', () => {
    expect(
      presentToolMoney(
        {
          moneyUnit: 'cents',
          total: 2,
          rows: [
            {
              currency: 'BRL',
              deltaCents: -5000025,
              cents: 12000,
              credit: { credit_limit_cents: 2500050 },
              ratio: -0.43,
            },
            { currency: 'USD', balanceCents: 12345, quantity: 2, missingCents: null },
          ],
        },
        'en-US',
        'BRL',
      ),
    ).toMatchObject({
      total: 2,
      rows: [
        {
          currency: 'BRL',
          deltaAmount: '-R$50,000.25',
          amount: 'R$120.00',
          credit: { credit_limit_amount: 'R$25,000.50' },
          ratio: -0.43,
        },
        { currency: 'USD', balanceAmount: '$123.45', quantity: 2, missingAmount: null },
      ],
    });
    const output = JSON.stringify(presentToolMoney({ amountCents: 12345 }, 'en-US', 'USD'));
    expect(output).toBe('{"amount":"$123.45"}');
    expect(output).not.toContain('12345');
  });
});
