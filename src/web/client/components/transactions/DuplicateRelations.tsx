import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { transactionPermalinkUrl } from '../../lib/app-hash.js';
import { DuplicatePairDialog } from './DuplicatePairDialog.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';

export function DuplicateRelations({
  transaction,
}: {
  readonly transaction: TransactionDetailRow;
}) {
  const { t } = useTranslation();
  const [pair, setPair] = useState<readonly string[] | null>(null);
  const pairs = transaction.reconciliation?.pairs ?? [];
  if (pairs.length === 0) return null;
  return (
    <section className="rounded border border-border p-3">
      <h3 className="font-semibold">{t('duplicates.linked')}</h3>
      {pairs.map((relation) => {
        const relatedId =
          relation.first_id === transaction.id ? relation.second_id : relation.first_id;
        return (
          <div key={relatedId} className="flex flex-wrap items-center gap-2 text-sm">
            <a className="underline" href={transactionPermalinkUrl(relatedId)}>
              {relatedId}
            </a>
            <span>
              {relation.survivor_id === transaction.id
                ? t('duplicates.counted')
                : t('duplicates.excluded')}
            </span>
            <button
              type="button"
              className="underline"
              onClick={() => setPair([relation.first_id, relation.second_id])}
            >
              {t('duplicates.reviewPair')}
            </button>
          </div>
        );
      })}
      {pair && <DuplicatePairDialog ids={pair} onClose={() => setPair(null)} onSaved={() => {}} />}
    </section>
  );
}
