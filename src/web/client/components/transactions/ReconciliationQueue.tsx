import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { ReconciliationIssue } from '../../../../db/transaction-reconciliation.js';
import type { UnifiedTriageItem } from '../../../triage-queue.js';
import { apiJson } from '../../lib/api.js';
import { withLocaleQuery } from '../../lib/api-locale.js';
import { Confidence } from '../format/Confidence.js';
import { FormattedDateTime } from '../format/dates.js';
import { DuplicatePairDialog } from './DuplicatePairDialog.js';
import { ObservationInstallmentSiblings } from './ObservationInstallmentSiblings.js';
import {
  ReconciliationDetailView,
  ReconciliationTransactionView,
} from './ReconciliationTransactionView.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';

export function ReconciliationQueueItem({
  item,
  onReviewed,
}: {
  readonly item: Exclude<UnifiedTriageItem, { kind: 'classification' }>;
  readonly onReviewed: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const busy = useIsMutating({ mutationKey: ['triage-write'] }) > 0;
  const dismiss = useMutation({
    mutationKey: ['triage-write'],
    mutationFn: async () => {
      if (item.kind === 'lifecycle')
        return apiJson('/api/transaction-reconciliation/dismiss-lifecycle', {
          method: 'POST',
          body: JSON.stringify({
            events: item.issues.map((issue) => ({
              transactionId: issue.transaction.id,
              statusChangedAt: issue.statusChangedAt,
            })),
          }),
        });
      const issue = item.issue;
      if (!('observation' in issue)) throw new Error('Only observations can be monitored');
      return apiJson('/api/transaction-reconciliation/dismiss', {
        method: 'POST',
        body: JSON.stringify({
          transactionId: issue.transaction.id,
          observationRevision: issue.observationRevision,
        }),
      });
    },
    onSuccess: async () => {
      onReviewed();
      await queryClient.invalidateQueries();
    },
    onError: async () => {
      await queryClient.invalidateQueries({ queryKey: ['unified-triage'] });
    },
  });
  return (
    <section className="space-y-4 rounded-lg border border-border bg-background p-4 shadow-sm">
      {item.kind === 'lifecycle' ? (
        <>
          <h3 className="font-semibold">
            {t('triage.lifecycleGroup', { count: item.issues.length })}
          </h3>
          <p className="text-sm text-muted-foreground">{t('triage.lifecycleSafety')}</p>
          <button
            type="button"
            disabled={busy}
            className="min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
            onClick={() => dismiss.mutate()}
          >
            {t('triage.dismissAllLifecycle', { count: item.issues.length })}
          </button>
          <ul className="max-h-96 space-y-3 overflow-y-auto">
            {item.issues.map((issue) => (
              <li key={issue.transaction.id} className="rounded border border-border p-3">
                <p className="text-sm font-medium">{issue.evidence}</p>
                <ReconciliationTransactionView row={issue.transaction} />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <h3 className="flex flex-wrap items-center gap-2 font-semibold">
            {t(`duplicates.flags.${item.issue.kind}`)}{' '}
            {item.issue.comparison && <Confidence value={item.issue.comparison.likeness} />}
          </h3>
          <p className="text-sm text-muted-foreground">
            {t(`duplicates.evidence.${item.issue.evidence}`, { defaultValue: item.issue.evidence })}
          </p>
          <p className="text-sm text-muted-foreground">{t('duplicates.caution')}</p>
          {'observation' in item.issue ? (
            <>
              {item.candidatePairsElsewhere > 0 && (
                <p className="text-sm text-muted-foreground">
                  {t('triage.candidatePairsElsewhere', { count: item.candidatePairsElsewhere })}
                </p>
              )}
              <ObservationReview issue={item.issue} onReviewed={onReviewed} />
              <p className="text-sm text-muted-foreground">{t('duplicates.observation.safety')}</p>
              <button
                type="button"
                disabled={busy}
                className="min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
                onClick={() => dismiss.mutate()}
              >
                {t('duplicates.observation.monitorAction')}
              </button>
            </>
          ) : (
            <DuplicatePairDialog
              inline
              ids={[item.issue.transaction.id, item.issue.related.id]}
              onClose={() => {}}
              onSaved={onReviewed}
            />
          )}
        </>
      )}
      {dismiss.error && (
        <p role="alert" className="text-sm text-destructive">
          {dismiss.error.message}
        </p>
      )}
    </section>
  );
}

function ObservationReview({
  issue,
  onReviewed,
}: {
  readonly issue: Extract<ReconciliationIssue, { kind: 'missing_upstream' | 'upstream_uncertain' }>;
  readonly onReviewed: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3">
      <ObservedTransaction issue={issue} />
      <p className="text-sm">
        {t('duplicates.observation.lastSeen')}{' '}
        {issue.observation.lastSeenAt ? (
          <FormattedDateTime value={issue.observation.lastSeenAt} includeSeconds />
        ) : (
          t('duplicates.observation.notRecorded')
        )}
      </p>
      <p className="text-sm">
        {t('duplicates.observation.lastChecked')}{' '}
        {issue.observation.lastCheckedAt ? (
          <FormattedDateTime value={issue.observation.lastCheckedAt} includeSeconds />
        ) : (
          t('duplicates.observation.notRecorded')
        )}
      </p>
      <p className="font-medium">{t(`duplicates.observation.${issue.recommendation}`)}</p>
      {issue.candidateSearchLimited && <p>{t('duplicates.observation.searchLimited')}</p>}
      {issue.candidates.map((candidate) => (
        <div key={candidate.transaction.id} className="space-y-3 rounded border border-border p-3">
          <p className="text-sm">{t(`duplicates.evidence.${candidate.evidence}`)}</p>
          <DuplicatePairDialog
            inline
            ids={[issue.transaction.id, candidate.transaction.id]}
            onClose={() => {}}
            onSaved={onReviewed}
          />
        </div>
      ))}
    </div>
  );
}

function ObservedTransaction({
  issue,
}: {
  readonly issue: Extract<ReconciliationIssue, { kind: 'missing_upstream' | 'upstream_uncertain' }>;
}) {
  const { i18n, t } = useTranslation();
  const { data, error, isLoading } = useQuery({
    queryKey: ['transaction-detail', issue.transaction.id, i18n.language],
    queryFn: () =>
      apiJson<{ transaction: TransactionDetailRow }>(
        withLocaleQuery(
          `/api/transactions/${encodeURIComponent(issue.transaction.id)}`,
          i18n.language,
        ),
      ),
  });
  const row = data?.transaction;
  return (
    <div className="space-y-3">
      {row ? (
        <ReconciliationDetailView row={row} />
      ) : (
        <ReconciliationTransactionView row={issue.transaction} />
      )}
      {(isLoading || error) && (
        <p className="text-sm" role="status">
          {error?.message ?? t('triage.loading')}
        </p>
      )}
      {row && <ObservationInstallmentSiblings transaction={row} />}
    </div>
  );
}
