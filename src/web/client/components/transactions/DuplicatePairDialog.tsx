import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { compareDuplicateTransactions } from '../../../../db/transaction-duplicate-likeness.js';
import { transactionAccountingAmount } from '../../../../db/transaction-foreign-amount.js';
import { apiJson } from '../../lib/api.js';
import { withLocaleQuery } from '../../lib/api-locale.js';
import { transactionPermalinkUrl } from '../../lib/app-hash.js';
import { CategoryBadge } from '../categories/CategoryBadge.js';
import { FormattedDateTime } from '../format/dates.js';
import { FormattedCurrency } from '../format/FormattedCurrency.js';
import { LabelBadgeList } from '../labels/LabelBadge.js';
import { Dialog } from '../ui/Dialog.js';
import { MaterialIcon } from '../ui/IconPicker.js';
import { Tooltip } from '../ui/Tooltip.js';
import { DuplicateComparisonView } from './DuplicateComparisonView.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';

export function DuplicatePairDialog({
  ids,
  onClose,
  onSaved,
  inline = false,
}: {
  readonly inline?: boolean;
  readonly ids: readonly string[];
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const busy = useIsMutating({ mutationKey: ['triage-write'] }) > 0;
  const { data, isLoading, error } = useQuery({
    queryKey: ['duplicate-pair', ...ids, i18n.language],
    queryFn: () =>
      Promise.all(
        ids.map(
          async (id) =>
            (
              await apiJson<{ transaction: TransactionDetailRow }>(
                withLocaleQuery(`/api/transactions/${encodeURIComponent(id)}`, i18n.language),
              )
            ).transaction,
        ),
      ),
    enabled: ids.length === 2 && ids[0] !== ids[1],
  });
  const mutation = useMutation({
    mutationKey: ['triage-write'],
    mutationFn: (survivorId: string | null) =>
      apiJson('/api/transaction-duplicates', {
        method: 'POST',
        body: JSON.stringify({
          transactionIds: ids,
          decision: survivorId ? 'duplicate' : 'separate',
          survivorId,
        }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries();
      toast.success(t('duplicates.saved'));
      onSaved();
      onClose();
    },
    onError: (failure: Error) => toast.error(failure.message),
  });
  const selectedIds = new Set(ids);
  const existingPairs = [
    ...new Map(
      data
        ?.flatMap((row) => row.reconciliation?.pairs ?? [])
        .filter((pair) => !selectedIds.has(pair.first_id) || !selectedIds.has(pair.second_id))
        .map((pair) => [`${pair.first_id}:${pair.second_id}`, pair]),
    ).values(),
  ];
  const currentRows = data?.filter((row) => !row.deleted_at) ?? [];
  const currentTotal = currentRows.reduce(
    (sum, row) =>
      sum + transactionAccountingAmount(row.amount_in_account_currency_cents, row.account_type),
    0,
  );
  const currentPair = data
    ?.flatMap((row) => row.reconciliation?.pairs ?? [])
    .find((pair) => selectedIds.has(pair.first_id) && selectedIds.has(pair.second_id));
  const separateRows =
    data?.filter(
      (row) =>
        !row.deleted_at ||
        (currentPair?.owned_deleted_at === row.deleted_at &&
          row.delete_reason === 'duplicate-pair' &&
          row.id !== currentPair.survivor_id),
    ) ?? [];
  const separateTotal = separateRows.reduce(
    (sum, row) =>
      sum + transactionAccountingAmount(row.amount_in_account_currency_cents, row.account_type),
    0,
  );
  const excludedOthers = new Set(
    existingPairs.flatMap((pair) => {
      const excludedId = pair.first_id === pair.survivor_id ? pair.second_id : pair.first_id;
      return selectedIds.has(excludedId) ? [] : [excludedId];
    }),
  );
  const content = (
    <>
      <p className="mb-4 text-sm text-muted-foreground">{t('duplicates.explanation')}</p>
      {(error || isLoading) && <p>{error?.message ?? t('triage.loading')}</p>}
      {data?.[0] && data[1] && (
        <DuplicateComparisonView
          comparison={compareDuplicateTransactions(
            { ...data[0], accepted_notes: data[0].annotation?.notes },
            { ...data[1], accepted_notes: data[1].annotation?.notes },
          )}
        />
      )}
      {data?.[0] && (
        <section
          className="mb-3 rounded border border-border bg-muted/30 p-3 text-sm"
          aria-live="polite"
        >
          <p className="font-medium">
            {t('duplicates.currentEffect', { count: currentRows.length })}{' '}
            <FormattedCurrency amountCents={currentTotal} currency={data[0].account_currency} />
          </p>
          {excludedOthers.size > 0 && (
            <p>{t('duplicates.othersUnchanged', { count: excludedOthers.size })}</p>
          )}
        </section>
      )}
      {existingPairs.length > 0 && (
        <section className="mb-3 rounded border border-border p-3 text-sm">
          <p>{t('duplicates.existingRelationships')}</p>
          {existingPairs.map((pair) => (
            <p key={`${pair.first_id}:${pair.second_id}`}>
              {[pair.first_id, pair.second_id].map((id) => (
                <a
                  key={id}
                  className="mr-2 break-all underline"
                  href={transactionPermalinkUrl(id)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {id} · {t(id === pair.survivor_id ? 'duplicates.counted' : 'duplicates.excluded')}
                </a>
              ))}
            </p>
          ))}
        </section>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        {data?.map((row) => (
          <div key={row.id} className="min-w-0 rounded border border-border p-3">
            <div className="mb-2 flex flex-wrap items-center gap-1">
              <Tooltip
                content={[
                  t('duplicates.originalAccount'),
                  row.connector_name,
                  row.account_display_name,
                  row.account_id,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <span className="inline-flex max-w-full items-center gap-1 rounded bg-muted px-2 py-1 text-xs">
                  <MaterialIcon
                    name={row.account_type === 'CREDIT' ? 'MdCreditCard' : 'MdAccountBalance'}
                    size={16}
                  />
                  <span className="truncate">{row.account_display_name ?? row.account_id}</span>
                </span>
              </Tooltip>
              {row.category_presentation && (
                <CategoryBadge presentation={row.category_presentation} variant="icon" />
              )}
              {row.annotation?.category && (
                <Tooltip
                  content={[row.annotation.category, row.annotation.subCategory]
                    .filter(Boolean)
                    .join(' / ')}
                >
                  <span className="inline-flex size-7 items-center justify-center rounded bg-muted text-muted-foreground">
                    <MaterialIcon name="MdCategory" size={18} />
                  </span>
                </Tooltip>
              )}
              <LabelBadgeList labels={row.annotation?.labelPresentations ?? []} variant="icon" />
            </div>
            <p className="font-medium">{row.description ?? row.display_name}</p>
            {row.installment_number !== null && row.total_installments !== null && (
              <p className="text-sm font-medium">
                {t('transactionDetail.installmentPlan', {
                  current: row.installment_number,
                  total: row.total_installments,
                })}
              </p>
            )}
            <a
              className="inline-flex items-center gap-1 text-sm underline"
              href={transactionPermalinkUrl(row.id)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('duplicates.openTransaction')}
              <MaterialIcon name="MdOpenInNew" size={14} />
            </a>
            <p>
              <FormattedDateTime value={row.occurred_at} includeSeconds /> · {row.status}
            </p>
            <FormattedCurrency
              amountCents={transactionAccountingAmount(
                row.amount_in_account_currency_cents,
                row.account_type,
              )}
              currency={row.account_currency}
            />
            {row.credit_card?.purchase_date && (
              <p className="text-sm">
                {t('duplicates.observation.purchase')}{' '}
                <FormattedDateTime value={row.credit_card.purchase_date} includeSeconds />
              </p>
            )}
            {row.annotation?.category && (
              <p className="text-sm">
                {[row.annotation.category, row.annotation.subCategory].filter(Boolean).join(' / ')}
              </p>
            )}
            <LabelBadgeList labels={row.annotation?.labelPresentations ?? []} />
            {row.annotation?.notes && (
              <p className="mt-2 whitespace-pre-wrap break-words text-sm">{row.annotation.notes}</p>
            )}
            <p className="break-all text-xs text-muted-foreground">{row.id}</p>
            {row.deleted_at && <p>{t('softDelete.deletedBanner')}</p>}
            <p className="mt-3 text-sm">
              {t('duplicates.keepEffect')}{' '}
              <FormattedCurrency
                amountCents={transactionAccountingAmount(
                  row.amount_in_account_currency_cents,
                  row.account_type,
                )}
                currency={row.account_currency}
              />
            </p>
            {existingPairs.some(
              (pair) =>
                pair.first_id === ids.find((id) => id !== row.id) ||
                pair.second_id === ids.find((id) => id !== row.id),
            ) && (
              <p className="mt-2 text-sm text-muted-foreground">{t('duplicates.blockedEffect')}</p>
            )}
            <button
              type="button"
              aria-label={`${t('duplicates.keepThis')} · ${row.id}`}
              className="mt-3 min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
              disabled={
                busy ||
                Boolean(row.deleted_at) ||
                existingPairs.some((pair) => {
                  const loserId = ids.find((id) => id !== row.id);
                  return (
                    (pair.survivor_id !== row.id &&
                      (pair.first_id === row.id || pair.second_id === row.id)) ||
                    pair.first_id === loserId ||
                    pair.second_id === loserId
                  );
                })
              }
              onClick={() => mutation.mutate(row.id)}
            >
              {t('duplicates.keepThis')}
            </button>
          </div>
        ))}
      </div>
      <p className="mt-4 text-sm text-muted-foreground">{t('duplicates.separateEffect')}</p>
      {data?.[0] && (
        <p className="text-sm">
          {t('duplicates.separateResult', { count: separateRows.length })}{' '}
          <FormattedCurrency amountCents={separateTotal} currency={data[0].account_currency} />
        </p>
      )}
      <button
        type="button"
        className="mt-2 min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
        disabled={busy || data?.length !== 2}
        onClick={() => mutation.mutate(null)}
      >
        {t('duplicates.separateChoice')}
      </button>
    </>
  );
  return inline ? (
    <section aria-label={t('duplicates.title')}>{content}</section>
  ) : (
    <Dialog open title={t('duplicates.title')} onClose={onClose} preventClose={mutation.isPending}>
      {content}
    </Dialog>
  );
}
