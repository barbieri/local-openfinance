import { useTranslation } from 'react-i18next';
import { transactionAccountingAmount } from '../../../../db/transaction-foreign-amount.js';
import { getDateTimeFormat } from '../../../../utils/intl-formatters.js';
import { transactionPermalinkUrl } from '../../lib/app-hash.js';
import { formatPaymentDocumentValue } from '../../lib/payment-document.js';
import { FormattedCurrency } from '../format/FormattedCurrency.js';

import {
  documentEvidence,
  type TransferLeg,
  type TransferPairProposal,
} from './transfer-proposal.js';

function documentLabel(key: string | null | undefined, missing: string): string {
  if (!key) return missing;
  const separator = key.indexOf(':');
  if (separator < 0) return key;
  const type = key.slice(0, separator);
  return `${type.toUpperCase()}: ${formatPaymentDocumentValue(type, key.slice(separator + 1))}`;
}

export function TransferLegLine({
  label,
  leg,
  accountName,
}: {
  readonly label: string;
  readonly leg: TransferLeg;
  readonly accountName: string | undefined;
}) {
  const { t, i18n } = useTranslation();
  const description = leg.description ?? leg.merchantName ?? '—';
  const date = new Date(leg.occurredAt);
  const dateText = Number.isNaN(date.getTime())
    ? leg.occurredAt
    : getDateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  return (
    <div className="text-sm">
      <span className="font-medium text-muted-foreground">{label}: </span>
      <span>{accountName ?? leg.accountName ?? leg.accountId}</span>
      <span className="text-muted-foreground"> · </span>
      <FormattedCurrency
        amountCents={transactionAccountingAmount(leg.amountCents, leg.accountType)}
        currency={leg.currency ?? 'BRL'}
      />
      <span className="text-muted-foreground"> · {dateText}</span>
      <div className="text-xs text-muted-foreground">{description}</div>
      <div>
        {t('transferEvidence.payer')}:{' '}
        {documentLabel(leg.payerDocumentKey, t('transferEvidence.notProvided'))}
      </div>
      <div>
        {t('transferEvidence.receiver')}:{' '}
        {documentLabel(leg.receiverDocumentKey, t('transferEvidence.notProvided'))}
      </div>
      <a
        className="inline-flex items-center gap-1 underline"
        href={transactionPermalinkUrl(leg.id)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t('transferEvidence.open')}
      </a>
    </div>
  );
}

export function TransferProposalDetails({
  proposal,
  accountNames = {},
}: {
  readonly proposal: TransferPairProposal;
  readonly accountNames?: Readonly<Record<string, string>>;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2">
      <p>{t(`transferEvidence.${documentEvidence(proposal)}`)}</p>
      <p>{t(`transferEvidence.account.${proposal.recipientAccountEvidence ?? 'unknown'}`)}</p>
      <TransferLegLine
        label={t('detectTransfers.outLeg')}
        leg={proposal.source}
        accountName={accountNames[proposal.source.accountId]}
      />
      <TransferLegLine
        label={t('detectTransfers.inLeg')}
        leg={proposal.destination}
        accountName={accountNames[proposal.destination.accountId]}
      />
    </div>
  );
}
