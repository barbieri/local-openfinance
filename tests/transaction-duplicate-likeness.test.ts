import { describe, expect, it } from 'vitest';
import { compareDuplicateTransactions } from '../src/db/transaction-duplicate-likeness.js';

const transaction = {
  account_id: 'account',
  amount_in_account_currency_cents: -25000,
  description: 'PAGAMENTO DEBITO EM CONTA',
  occurred_at: '2026-09-11T03:00:00Z',
  status: 'POSTED',
  raw_json: '{}',
};

describe('duplicate likeness evidence', () => {
  it('matches saved notes to raw merchant identity without rewarding generic or shared notes', () => {
    const pending = {
      ...transaction,
      description: 'Pagamento de boleto DDA PAG TIT',
      accepted_notes: 'Internet FiberNet',
      status: 'PENDING',
    };
    const posted = { ...transaction, description: 'Pagamento de boleto FIBERNET TELECOM LTDA' };
    expect(compareDuplicateTransactions(pending, posted)).toMatchObject({
      acceptedNoteMatch: true,
    });
    expect(compareDuplicateTransactions(posted, pending).acceptedNoteMatch).toBe(true);
    for (const note of [
      'Internet',
      'Boleto',
      'Casa',
      'mensalidade escola',
      'Alimentação',
      'Transferência',
      'Pagamento fornecedor',
      'Assinatura',
    ]) {
      expect(
        compareDuplicateTransactions({ ...pending, accepted_notes: note }, posted)
          .acceptedNoteMatch,
      ).toBe(false);
    }
    for (const text of [
      'TRANSFERENCIA PIX',
      'Pagamento fornecedor',
      'Assinatura mensal',
      'Mensalidade dezembro',
      'Pagamento referente novembro',
    ]) {
      expect(
        compareDuplicateTransactions(
          { ...pending, accepted_notes: text },
          { ...posted, description: text },
        ).acceptedNoteMatch,
      ).toBe(false);
    }
    expect(
      compareDuplicateTransactions(pending, { ...pending, status: 'POSTED' }).acceptedNoteMatch,
    ).toBe(false);
    expect(compareDuplicateTransactions(pending, { ...posted, account_id: 'other' })).toMatchObject(
      {
        accountConflict: true,
        acceptedNoteMatch: false,
        likeness: 0,
      },
    );
    expect(
      compareDuplicateTransactions(pending, {
        ...posted,
        description: 'Other',
        raw_json: '{"merchant":{"businessName":"FIBERNET TELECOM LTDA"}}',
      }).acceptedNoteMatch,
    ).toBe(true);
    expect(
      compareDuplicateTransactions(pending, {
        ...posted,
        description: 'Other',
        raw_json: '{"paymentData":{"receiver":{"name":"FIBERNET TELECOM LTDA"}}}',
      }).acceptedNoteMatch,
    ).toBe(true);
  });

  it('recognizes the Sicoob shared-provider pattern with different IDs without requiring equal descriptions', () => {
    const a = {
      ...transaction,
      raw_json: '{"providerId":"same","creditCardMetadata":{"billId":"bill"}}',
    };
    const b = { ...a, description: 'Pagamento recebido' };
    const result = compareDuplicateTransactions(a, b);
    expect(result).toMatchObject({
      sharedProviderReference: true,
      likeness: 0.99,
      dateDifferenceDays: 0,
    });
  });

  it('exposes receiver conflict and does not score the account-holder payer as duplicate evidence', () => {
    const raw = (receiver: string) =>
      JSON.stringify({
        paymentData: {
          payer: { name: 'Account holder', documentNumber: { type: 'CPF', value: '12345678901' } },
          receiver: { name: 'Shop', documentNumber: { type: 'CNPJ', value: receiver } },
        },
      });
    const result = compareDuplicateTransactions(
      { ...transaction, raw_json: raw('12345678000101') },
      { ...transaction, raw_json: raw('98765432000102') },
    );
    expect(result).toMatchObject({
      payerMatch: true,
      receiverConflict: true,
      receiverMatch: false,
    });
    expect(result.first.payer.name).toBe('Account holder');
    expect(result.likeness).toBeLessThan(0.5);
    const payerOnly = JSON.stringify({
      paymentData: { payer: { documentNumber: { type: 'CPF', value: '12345678901' } } },
    });
    expect(
      compareDuplicateTransactions(
        { ...transaction, raw_json: payerOnly },
        { ...transaction, raw_json: payerOnly },
      ).likeness,
    ).toBe(compareDuplicateTransactions(transaction, transaction).likeness);
  });

  it('does not reward the account-holder receiver on income from different payers', () => {
    const raw = (payer: string) =>
      JSON.stringify({
        paymentData: {
          payer: { documentNumber: { type: 'CPF', value: payer } },
          receiver: { documentNumber: { type: 'CPF', value: '12345678901' } },
        },
      });
    const a = {
      ...transaction,
      amount_in_account_currency_cents: 25000,
      raw_json: raw('11111111111'),
    };
    const b = { ...a, raw_json: raw('22222222222') };
    expect(compareDuplicateTransactions(a, b)).toMatchObject({
      receiverMatch: true,
      counterpartyMatch: false,
      counterpartyConflict: true,
    });
    expect(compareDuplicateTransactions(a, b).likeness).toBeLessThan(0.5);
  });

  it('preserves elapsed seconds for same-day payments without changing the likeness score', () => {
    const first = { ...transaction, occurred_at: '2026-09-27T12:00:10.000Z' };
    const second = { ...transaction, occurred_at: '2026-09-27T12:00:37.500Z' };
    expect(compareDuplicateTransactions(first, second)).toMatchObject({
      dateDifferenceDays: 0,
      timeDifferenceSeconds: 27.5,
      likeness: compareDuplicateTransactions(first, first).likeness,
    });
    expect(compareDuplicateTransactions(second, first).timeDifferenceSeconds).toBe(27.5);
  });

  it('uses local calendar day differences and treats unknown peers and invalid raw metadata as unknown', () => {
    const result = compareDuplicateTransactions(
      { ...transaction, occurred_at: '2026-09-12T02:59:00Z', raw_json: 'invalid' },
      { ...transaction, occurred_at: '2026-09-12T03:00:00Z' },
    );
    expect(result.dateDifferenceDays).toBe(1);
    expect(result.first.receiver).toEqual({ name: null, document: null });
    expect(result.sharedProviderReference).toBe(false);
  });
});
