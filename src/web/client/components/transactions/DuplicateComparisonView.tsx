import { useTranslation } from 'react-i18next';
import type { DuplicateComparison } from '../../../../db/transaction-duplicate-likeness.js';
import { Confidence } from '../format/Confidence.js';

export function DuplicateComparisonView({
  comparison,
}: {
  readonly comparison: DuplicateComparison;
}) {
  const { t } = useTranslation();
  return (
    <div className="my-3 space-y-2 rounded border border-border p-3 text-sm">
      <p>
        {t('duplicates.likeness')} <Confidence value={comparison.likeness} />
      </p>
      <p className="text-xs text-muted-foreground">{t('duplicates.scoreNote')}</p>
      <div className="grid grid-cols-2 gap-3">
        {[comparison.first, comparison.second].map((side, index) => (
          <div key={index === 0 ? 'first' : 'second'} className="min-w-0 break-words">
            <p className="font-medium">
              {t(index === 0 ? 'duplicates.first' : 'duplicates.second')}
            </p>
            <p>
              {t('duplicates.payer')} {side.payer.name ?? '—'} {side.payer.document ?? '—'}
            </p>
            <p>
              {t('duplicates.receiver')} {side.receiver.name ?? '—'} {side.receiver.document ?? '—'}
            </p>
          </div>
        ))}
      </div>
      <p>
        {t('duplicates.descriptionLikeness')} <Confidence value={comparison.descriptionLikeness} />
      </p>
      <p>
        {comparison.dateDifferenceDays === 0
          ? t(
              comparison.timeDifferenceSeconds < 60
                ? 'duplicates.timeDifferenceSeconds'
                : comparison.timeDifferenceSeconds < 3600
                  ? 'duplicates.timeDifferenceMinutes'
                  : 'duplicates.timeDifferenceHours',
              {
                hours: Math.floor(comparison.timeDifferenceSeconds / 3600),
                minutes: Math.floor((comparison.timeDifferenceSeconds % 3600) / 60),
                seconds: Math.floor(comparison.timeDifferenceSeconds % 60),
              },
            )
          : t('duplicates.dateDifference', { count: comparison.dateDifferenceDays })}
      </p>
      {comparison.accountConflict && (
        <p className="text-red-600">{t('duplicates.accountConflict')}</p>
      )}
      {comparison.acceptedNoteMatch && <p>{t('duplicates.evidence.accepted_note_identity')}</p>}
      {!comparison.accountConflict && comparison.sharedProviderReference && (
        <p>{t('duplicates.evidence.shared_provider_reference')}</p>
      )}
      {comparison.counterpartyConflict && (
        <p className="text-red-600">{t('duplicates.counterpartyConflict')}</p>
      )}
      {comparison.payerMatch && (
        <p className="text-muted-foreground">{t('duplicates.samePayer')}</p>
      )}
    </div>
  );
}
