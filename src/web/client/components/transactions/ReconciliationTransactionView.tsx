import { useTranslation } from 'react-i18next';
import { duplicateInstallmentIdentity } from '../../../../db/transaction-duplicate-installments.js';
import { parseDuplicateRaw } from '../../../../db/transaction-duplicate-likeness.js';
import { transactionAccountingAmount } from '../../../../db/transaction-foreign-amount.js';
import type { ReconciliationTransaction } from '../../../../db/transaction-reconciliation.js';
import { transactionPermalinkUrl } from '../../lib/app-hash.js';
import { FormattedDateTime } from '../format/dates.js';
import { FormattedCurrency } from '../format/FormattedCurrency.js';
import { LabelBadgeList } from '../labels/LabelBadge.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';

export function ReconciliationTransactionView({
  row,
}: {
  readonly row: ReconciliationTransaction;
}) {
  const { t } = useTranslation();
  return (
    <div className="my-2 text-sm">
      <a
        className="underline"
        href={transactionPermalinkUrl(row.id)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {row.description ?? row.id}
      </a>
      <p title={row.account_id}>
        {row.account_name} · {row.status} · {row.currency}
      </p>
      <p>
        <FormattedDateTime value={row.occurred_at} includeSeconds /> ·{' '}
        <FormattedCurrency
          amountCents={transactionAccountingAmount(
            row.amount_in_account_currency_cents,
            row.account_type,
          )}
          currency={row.account_currency}
        />
        {row.deleted_at ? ` · ${t('softDelete.deletedBanner')}` : ''}
      </p>
      {row.installment.hasEvidence && (
        <p>
          {t('duplicates.observation.installment', {
            number: row.installment.number ?? '?',
            total: row.installment.total ?? '?',
            card: row.installment.card ?? '?',
          })}
        </p>
      )}
      {row.installment.purchaseDate && (
        <p>
          {t('duplicates.observation.purchase')}{' '}
          <FormattedDateTime value={row.installment.purchaseDate} includeSeconds />
        </p>
      )}
      <a
        className="text-xs underline"
        href={transactionPermalinkUrl(row.id)}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t('duplicates.openTransaction')}
      </a>
    </div>
  );
}

export function ReconciliationDetailView({ row }: { readonly row: TransactionDetailRow }) {
  return (
    <div className="rounded border border-border p-3">
      <ReconciliationTransactionView
        row={{
          ...row,
          account_name: row.account_display_name ?? row.account_id,
          account_type: row.account_type ?? '',
          installment: duplicateInstallmentIdentity(
            parseDuplicateRaw(row.raw_json),
            row.description,
          ),
        }}
      />
      {row.category_presentation && (
        <p className="text-sm">
          {row.category_presentation.path ?? row.category_presentation.name}
        </p>
      )}
      {row.annotation && (
        <div className="space-y-2 text-sm">
          <p>{[row.annotation.category, row.annotation.subCategory].filter(Boolean).join(' / ')}</p>
          <LabelBadgeList labels={row.annotation.labelPresentations ?? []} />
          <p className="whitespace-pre-wrap break-words">{row.annotation.notes}</p>
        </div>
      )}
    </div>
  );
}
