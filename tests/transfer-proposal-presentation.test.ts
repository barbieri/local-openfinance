import { readFileSync } from 'node:fs';
import i18n from 'i18next';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initReactI18next } from 'react-i18next';
import { describe, expect, it } from 'vitest';
import { TransferProposalDetails } from '../src/web/client/components/transactions/TransferProposalDetails.js';
import {
  canLinkAll,
  documentEvidence,
  type TransferPairProposal,
} from '../src/web/client/components/transactions/transfer-proposal.js';

function pair(sourceId: string, destinationId: string): TransferPairProposal {
  const leg = {
    accountId: 'account',
    occurredAt: '2026-01-01T12:00:00Z',
    amountCents: 100,
    merchantName: null,
    description: null,
    payerDocumentKey: 'CPF:1',
    receiverDocumentKey: 'CPF:2',
  };
  return {
    source: { ...leg, id: sourceId },
    destination: { ...leg, id: destinationId },
    kind: 'internal',
    confidence: 1,
    amountConfidence: 1,
    timeConfidence: 1,
  };
}

describe('transfer alternatives safety', () => {
  it('rejects bulk linking overlapping alternatives but allows independent pairs', () => {
    expect(canLinkAll([pair('a', 'b'), pair('a', 'c')])).toBe(false);
    expect(canLinkAll([pair('a', 'b'), pair('c', 'd')])).toBe(true);
  });
  it('distinguishes conflicting, agreeing and incomplete document evidence', () => {
    const proposal = pair('a', 'b');
    expect(documentEvidence(proposal)).toBe('agreement');
    const conflict = {
      ...proposal,
      destination: { ...proposal.destination, payerDocumentKey: 'CPF:3' },
    };
    expect(documentEvidence(conflict)).toBe('conflict');
    expect(canLinkAll([conflict])).toBe(false);
    expect(
      documentEvidence({
        ...proposal,
        destination: { ...proposal.destination, payerDocumentKey: null },
      }),
    ).toBe('missing');
  });
});

describe('transfer candidate details', () => {
  it('renders both accounts, amounts, formatted documents and real transaction permalinks', async () => {
    await i18n.use(initReactI18next).init({
      resources: {
        'en-US': {
          translation: JSON.parse(
            readFileSync(new URL('../src/locales/en-US.json', import.meta.url), 'utf8'),
          ),
        },
      },
      lng: 'en-US',
      interpolation: { escapeValue: false },
    });
    const proposal = pair('debit', 'credit');
    const html = renderToStaticMarkup(
      createElement(TransferProposalDetails, {
        proposal: {
          ...proposal,
          source: {
            ...proposal.source,
            accountName: 'Example Co',
            amountCents: -5000000,
            payerDocumentKey: 'cnpj:12345678000199',
            receiverDocumentKey: 'cpf:12345678901',
            description: 'Dividend payment',
          },
          destination: {
            ...proposal.destination,
            accountName: 'Brokerage Acct',
            amountCents: 5000000,
            payerDocumentKey: 'cnpj:12345678000199',
            receiverDocumentKey: 'cpf:98765432199',
          },
        },
      }),
    );
    expect(html).toContain('Example Co');
    expect(html).toContain('Brokerage Acct');
    expect(html).toContain('50,000.00');
    expect(html).toContain('Dividend payment');
    expect(html).toContain('12.345.678/0001-99');
    expect(html).toContain('123.456.789-01');
    expect(html).toContain('987.654.321-99');
    expect(html).toContain('/#/transaction/debit');
    expect(html).toContain('/#/transaction/credit');
    expect(html).toContain('conflict');
  });
});
