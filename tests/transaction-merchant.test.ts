import { describe, expect, it } from 'vitest';
import {
  parseCreditCardInstallmentMetadata,
  resolveTransactionMerchantAndDescription,
  stripCreditCardInstallmentSuffix,
} from '../src/openfinance/transaction-merchant.js';

describe('transaction merchant parsing', () => {
  it('strips credit card installment suffix using creditCardMetadata', () => {
    const metadata = { installmentNumber: 9, totalInstallments: 12 };
    expect(stripCreditCardInstallmentSuffix('Disney Plus       09/12', metadata)).toBe(
      'Disney Plus',
    );
  });

  it('strips zero-padded installment suffix when total is single digit', () => {
    const metadata = { installmentNumber: 1, totalInstallments: 3 };
    expect(stripCreditCardInstallmentSuffix('Store Purchase 01/03', metadata)).toBe(
      'Store Purchase',
    );
  });

  it('preserves merchant enrichment while decoding the PIX memo', () => {
    const result = resolveTransactionMerchantAndDescription({
      description:
        'PIX EMITIDO OUTRA IF - Pagamento Pix|@***.123.456-**|@servico de manutencao de piscina Jardim E|@xemplo',
      merchant: { name: 'Pool Maintenance Co', businessName: 'POOL MAINTENANCE LTDA' },
      paymentData: {},
    });

    expect(result.merchantName).toBe('POOL MAINTENANCE LTDA');
    expect(result.description).toBe('servico de manutencao de piscina Jardim Exemplo');
  });

  it('falls back to merchant.businessName when name is absent', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'Some purchase',
      merchant: { businessName: 'NETFLIX ENTRETENIMENTO BRASIL LTDA.' },
      paymentData: {},
    });

    expect(result.merchantName).toBe('NETFLIX ENTRETENIMENTO BRASIL LTDA.');
  });

  it('accepts merchant as a plain string', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'Some purchase',
      merchant: 'McDonalds',
      paymentData: {},
    });

    expect(result.merchantName).toBe('McDonalds');
  });

  it('parses Sicoob outbound PIX pipe descriptions', () => {
    const result = resolveTransactionMerchantAndDescription({
      description:
        'PIX EMITIDO OUTRA IF - Pagamento Pix|@***.123.456-**|@servico de manutencao de piscina Jardim E|@xemplo',
      paymentData: {},
    });

    expect(result.merchantName).toBe('***.123.456-**');
    expect(result.description).toBe('servico de manutencao de piscina Jardim Exemplo');
  });

  it('parses Sicoob inbound PIX pipe descriptions', () => {
    const result = resolveTransactionMerchantAndDescription({
      description:
        'PIX RECEBIDO - OUTRA IF - Recebimento Pix|@MARIA DA SILVA|@***.654.321-**|@REEMBOLSO',
      paymentData: {},
    });

    expect(result.merchantName).toBe('MARIA DA SILVA (***.654.321-**)');
    expect(result.description).toBe('REEMBOLSO');
  });

  it.each([
    ['PIX EMITIDO OUTRA IF - Pix enviado', 'Carlos|@***.123.456-**', 'Carlos'],
    ['PIX EMITIDO OUTRA IF - Pagamento Pix', 'Carlos|@***.123.456-**', 'Carlos'],
    [
      'PIX EMITIDO OUTRA IF - MESMA TIT. - Pagamento Pix',
      '12.345.678 0001-99',
      '12.345.678 0001-99',
    ],
    [
      'PIX RECEBIDO - OUTRA IF - Pix recebido',
      'Example Co|@98.765.432 0001-99',
      'Example Co (98.765.432 0001-99)',
    ],
    ['PIX RECEBIDO - OUTRA IF - Recebimento Pix', 'Carlos', 'Carlos'],
    ['PIX EMITIDO OUTRA IF - Pix enviado', 'Carlos', 'Carlos'],
    ['PIX RECEBIDO - OUTRA IF - Pix recebido', '***.123.456-**', '***.123.456-**'],
    ['PIX EMITIDO OUTRA IF - Pix enviado', '|@***.123.456-**', '***.123.456-**'],
  ])('decodes observed layout %s', (header, fields, merchantName) => {
    const description = `${header}|@${fields}|@servico de manutencao de piscina Jardim E|@xemplo`;
    expect(
      resolveTransactionMerchantAndDescription({ description, merchant: description }),
    ).toEqual({
      merchantName,
      description: 'servico de manutencao de piscina Jardim Exemplo',
    });
  });

  it('does not treat a plain pipe or an unrelated transfer layout as PIX fields', () => {
    for (const description of [
      'PIX EMITIDO OUTRA IF - Pix enviado|Name|memo',
      'TRANSF. FAV|@Name|@memo',
    ]) {
      expect(resolveTransactionMerchantAndDescription({ description }).description).toBe(
        description,
      );
    }
  });

  it('preserves literal pipe characters in memo and retains raw description when memo is empty', () => {
    const header = 'PIX EMITIDO OUTRA IF - Pix enviado|@Carlos|@***.123.456-**|@';
    expect(
      resolveTransactionMerchantAndDescription({ description: `${header}a|b` }).description,
    ).toBe('a|b');
    expect(resolveTransactionMerchantAndDescription({ description: header }).description).toBe(
      header,
    );
  });

  it('prefers paymentData.receiver for Itau Pix enviado', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'Pix enviado Joao Silva',
      paymentData: { receiver: 'Joao Silva' },
    });

    expect(result.merchantName).toBe('Joao Silva');
  });

  it('parses Itau PIX QR code payments from the description suffix', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'Pagamento de Pix QR Code Carlos Oliveira Léon',
      paymentData: {},
    });

    expect(result.merchantName).toBe('Carlos Oliveira Léon');
  });

  it('strips installment suffix when resolving default merchant names', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'Disney Plus       09/12',
      creditCardMetadata: { installmentNumber: 9, totalInstallments: 12 },
    });

    expect(result.merchantName).toBe('Disney Plus');
    expect(result.description).toBe('Disney Plus       09/12');
  });

  it('strips glued installment suffix from credit card descriptions', () => {
    const result = resolveTransactionMerchantAndDescription({
      description: 'PORTO SEGURO CIA S01/06',
      paymentData: {},
    });

    expect(result.merchantName).toBe('PORTO SEGURO CIA S');
    expect(result.description).toBe('PORTO SEGURO CIA S01/06');
  });

  it('reads creditCardMetadata installment fields from raw_json', () => {
    expect(
      parseCreditCardInstallmentMetadata({
        creditCardMetadata: { installmentNumber: 3, totalInstallments: 10 },
      }),
    ).toEqual({
      installmentNumber: 3,
      totalInstallments: 10,
    });
  });
});
