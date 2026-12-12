import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { apiJson } from '../../lib/api.js';
import { withLocaleQuery } from '../../lib/api-locale.js';
import { ReconciliationDetailView } from './ReconciliationTransactionView.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';

export function ObservationInstallmentSiblings({
  transaction,
}: {
  readonly transaction: TransactionDetailRow;
}) {
  const { t, i18n } = useTranslation();
  const enabled = (transaction.total_installments ?? 0) > 1;
  const { data, isLoading, error } = useQuery({
    queryKey: ['installment-plan', transaction.id, i18n.language, 'with-siblings'],
    queryFn: () =>
      apiJson<{ plan: { siblings: TransactionDetailRow[] } | null }>(
        withLocaleQuery(
          `/api/transactions/${encodeURIComponent(transaction.id)}/installment-plan?include-siblings=true`,
          i18n.language,
        ),
      ),
    enabled,
  });
  if (!enabled) return null;
  const siblings = data?.plan?.siblings ?? [];
  return (
    <section className="space-y-3 rounded border border-border p-3">
      <h4 className="font-medium">{t('triage.siblingsTitle', { count: siblings.length })}</h4>
      <p className="text-sm text-muted-foreground">{t('triage.siblingsSafety')}</p>
      {isLoading && <p className="text-sm">{t('triage.loading')}</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
      {!isLoading && !error && siblings.length === 0 && (
        <p className="text-sm">{t('triage.siblingsEmpty')}</p>
      )}
      {siblings.map((row) => (
        <ReconciliationDetailView key={row.id} row={row} />
      ))}
    </section>
  );
}
