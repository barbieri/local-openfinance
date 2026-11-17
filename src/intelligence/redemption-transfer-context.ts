import { getNumberFormat } from '../utils/intl-formatters.js';
import { daysBetween } from './report-analysis-helpers.js';

export type BankCashEvidence = {
  readonly id: string;
  readonly accountId: string;
  readonly account: string;
  readonly date: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly status: string | null;
  readonly href: string;
};

export type LinkedBankTransfer = BankCashEvidence & {
  readonly groupId: string;
  readonly kind: string;
};

export function buildRedemptionTransferCandidates(
  redemptions: readonly BankCashEvidence[],
  transfers: readonly LinkedBankTransfer[],
  language: string,
) {
  const groups = new Map<string, BankCashEvidence[]>();
  for (const row of redemptions) {
    if (row.status !== 'POSTED' || row.amountCents <= 0) continue;
    const key = JSON.stringify([row.accountId, row.date, row.currency]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()]
    .flatMap((rows) => {
      const source = rows[0];
      if (!source) return [];
      const redemptionCents = rows.reduce((sum, row) => sum + row.amountCents, 0);
      return transfers.flatMap((transfer) => {
        const elapsed = daysBetween(source.date, transfer.date);
        const transferCents = -transfer.amountCents;
        const share = transferCents / redemptionCents;
        if (
          transfer.status !== 'POSTED' ||
          transfer.accountId !== source.accountId ||
          transfer.currency !== source.currency ||
          elapsed < 0 ||
          elapsed > 3 ||
          share < 0.9 ||
          share > 1.1
        )
          return [];
        const destination = transfers.find(
          (row) =>
            row.groupId === transfer.groupId &&
            row.id !== transfer.id &&
            row.status === 'POSTED' &&
            row.currency === transfer.currency &&
            row.amountCents === transferCents,
        );
        return [
          {
            kind: 'near-total-redemption-transfer',
            currency: source.currency,
            sourceAccount: source.account,
            redemptionDate: source.date,
            redemptionCount: rows.length,
            redemptionCents,
            transferCents,
            differenceCents: redemptionCents - transferCents,
            transferShare: getNumberFormat(language, {
              style: 'percent',
              maximumFractionDigits: 2,
            }).format(share),
            redemptionEvidence: rows.map(({ id, href, amountCents }) => ({
              id,
              href,
              amountCents,
            })),
            transfer,
            destination: destination ?? null,
            basis:
              'Candidate connection: posted redemption credits in one account/currency on one date, followed within three calendar days by a linked posted outflow of 90–110% of their sum. The percentage and difference compare amounts, not investment return or remaining account balance. Timing/amount similarity does not prove funding or ownership of an unseen destination investment. Inspect other cash flows and confirmed context. Multiple candidates are alternatives, not additive flows.',
          },
        ];
      });
    })
    .sort((a, b) => b.transferCents - a.transferCents)
    .slice(0, 8);
}
