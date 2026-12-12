import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReconciliationIssue } from '../../../../db/transaction-reconciliation.js';
import { apiJson } from '../../lib/api.js';
import { Confidence } from '../format/Confidence.js';
import { FormattedDateTime } from '../format/dates.js';
import { DuplicateComparisonView } from './DuplicateComparisonView.js';
import { DuplicatePairDialog } from './DuplicatePairDialog.js';
import { ReconciliationTransactionView } from './ReconciliationTransactionView.js';

export function ReconciliationQueue() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const dismiss = useMutation({
    mutationFn: (issue: ReconciliationIssue) =>
      apiJson('/api/transaction-reconciliation/dismiss', {
        method: 'POST',
        body: JSON.stringify({
          transactionId: issue.transaction.id,
          statusChangedAt: issue.statusChangedAt,
          observationRevision: issue.observationRevision,
        }),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['transaction-reconciliation'] }),
  });
  const [pair, setPair] = useState<readonly string[] | null>(null);
  const [limit, setLimit] = useState(10);
  const { data, isLoading, error } = useQuery({
    queryKey: ['transaction-reconciliation'],
    queryFn: () => apiJson<{ issues: ReconciliationIssue[] }>('/api/transaction-reconciliation'),
  });
  return (
    <section className="rounded border border-border p-3">
      <h3 className="font-semibold">{t('duplicates.reviewTitle')}</h3>
      <p className="text-sm text-muted-foreground">{t('duplicates.caution')}</p>
      {(error || isLoading) && <p>{error?.message ?? t('triage.loading')}</p>}
      {!isLoading && !error && data?.issues.length === 0 && <p>{t('duplicates.noIssues')}</p>}
      {dismiss.error && <p role="alert">{dismiss.error.message}</p>}
      <ul className="mt-3 flex flex-col gap-3">
        {data?.issues.slice(0, limit).map((issue) => (
          <li
            key={`${issue.kind}:${issue.transaction.id}:${issue.related?.id ?? ''}`}
            className="rounded border border-border p-2"
          >
            <strong className="text-sm">
              {t(`duplicates.flags.${issue.kind}`)}{' '}
              {issue.comparison && <Confidence value={issue.comparison.likeness} />}
            </strong>
            <p className="text-xs text-muted-foreground">
              {t(`duplicates.evidence.${issue.evidence}`, { defaultValue: issue.evidence })}
            </p>
            {[issue.transaction, ...(issue.related ? [issue.related] : [])].map((row) => (
              <ReconciliationTransactionView key={row.id} row={row} />
            ))}
            {'observation' in issue && (
              <div className="space-y-2 text-sm">
                <p>
                  {t('duplicates.observation.lastSeen')}{' '}
                  {issue.observation.lastSeenAt ? (
                    <FormattedDateTime value={issue.observation.lastSeenAt} includeSeconds />
                  ) : (
                    t('duplicates.observation.notRecorded')
                  )}
                </p>
                <p>
                  {t('duplicates.observation.lastChecked')}{' '}
                  {issue.observation.lastCheckedAt ? (
                    <FormattedDateTime value={issue.observation.lastCheckedAt} includeSeconds />
                  ) : (
                    t('duplicates.observation.notRecorded')
                  )}
                </p>
                <p className="font-medium">{t(`duplicates.observation.${issue.recommendation}`)}</p>
                <p className="text-xs text-muted-foreground">
                  {t('duplicates.observation.safety')}
                </p>
                {issue.candidateSearchLimited && <p>{t('duplicates.observation.searchLimited')}</p>}
                {issue.candidates.map((candidate) => (
                  <div key={candidate.transaction.id} className="rounded border border-border p-2">
                    <p>{t(`duplicates.evidence.${candidate.evidence}`)}</p>
                    <ReconciliationTransactionView row={candidate.transaction} />
                    <DuplicateComparisonView comparison={candidate.comparison} />
                    <button
                      type="button"
                      className="rounded border border-border px-2 py-1"
                      onClick={() => setPair([issue.transaction.id, candidate.transaction.id])}
                    >
                      {t('duplicates.reviewPair')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {issue.comparison && <DuplicateComparisonView comparison={issue.comparison} />}
            {issue.kind !== 'possible_duplicate' && (
              <button
                type="button"
                className="mt-2 rounded border border-border px-2 py-1 text-sm"
                disabled={dismiss.isPending}
                onClick={() => dismiss.mutate(issue)}
              >
                {t(
                  'observation' in issue
                    ? 'duplicates.observation.monitorAction'
                    : 'duplicates.dismiss',
                )}
              </button>
            )}
            {issue.related && (
              <button
                type="button"
                className="mt-2 rounded border border-border px-2 py-1 text-sm"
                onClick={() => setPair([issue.transaction.id, issue.related?.id ?? ''])}
              >
                {t('duplicates.reviewPair')}
              </button>
            )}
          </li>
        ))}
      </ul>
      {(data?.issues.length ?? 0) > limit && (
        <button type="button" className="mt-3 underline" onClick={() => setLimit(limit + 10)}>
          {t('duplicates.showMore')}
        </button>
      )}
      {pair && <DuplicatePairDialog ids={pair} onClose={() => setPair(null)} onSaved={() => {}} />}
    </section>
  );
}
