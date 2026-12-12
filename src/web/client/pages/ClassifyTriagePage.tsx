import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { resolveStoredCategorySelectId } from '../../../db/category-select-id.js';
import { nextTriageItemId, selectTriageItem, type UnifiedTriageItem } from '../../triage-queue.js';
import { PrecomputeProgressView } from '../components/classify-triage/PrecomputeProgressView.js';
import type { LabelRecord } from '../components/labels/LabelEditDialog.js';
import { ReconciliationQueueItem } from '../components/transactions/ReconciliationQueue.js';
import { TransactionEditPanel } from '../components/transactions/TransactionEditPanel.js';
import type { ClassificationProposal } from '../components/transactions/transaction-classification-form-state.js';
import type { TransactionDetailRow } from '../components/transactions/transaction-detail-types.js';
import { usePrecomputeBackgroundJob } from '../hooks/use-background-job.js';
import { apiJson } from '../lib/api.js';
import { withLocaleQuery } from '../lib/api-locale.js';

type TriageItem = {
  readonly entryId: string;
  readonly proposal: ClassificationProposal | null;
  readonly confidence: number | null;
  readonly usedClassifier: boolean;
};

type TriageSavePayload = {
  readonly applyToInstallmentSiblings: boolean;
  readonly categoryOverrideId: string;
  readonly annotationCategoryId: string;
  readonly annotationSubCategoryId: string;
  readonly selectedLabelIds: readonly string[];
  readonly notes: string;
  readonly reasoning: string | null;
  readonly totalInstallments: number | null;
};

function TriagePrecomputeControls({
  clearPending,
  running,
  canAbort,
  onClearPendingChange,
  onStart,
  onAbort,
}: {
  readonly clearPending: boolean;
  readonly running: boolean;
  readonly canAbort: boolean;
  readonly onClearPendingChange: (checked: boolean) => void;
  readonly onStart: () => void;
  readonly onAbort: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={clearPending}
          disabled={running}
          onChange={(event) => onClearPendingChange(event.target.checked)}
        />
        <span>{t('triage.clearPending')}</span>
      </label>
      <button
        type="button"
        disabled={running}
        className="rounded bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
        onClick={onStart}
      >
        {running ? t('triage.precomputeRunning') : t('triage.precompute')}
      </button>
      {canAbort && (
        <button
          type="button"
          className="rounded border border-destructive px-4 py-2 text-sm text-destructive"
          onClick={onAbort}
        >
          {t('jobs.abort')}
        </button>
      )}
    </div>
  );
}

function useClassifyTriageMutations(
  item: TriageItem | null,
  queryClient: ReturnType<typeof useQueryClient>,
  onReviewed: () => void,
) {
  const { t } = useTranslation();

  const applyMutation = useMutation({
    mutationKey: ['triage-write'],
    mutationFn: async (payload: TriageSavePayload) => {
      if (!item) {
        return;
      }
      await apiJson(`/api/classify/triage/${item.entryId}/apply`, {
        method: 'POST',
        body: JSON.stringify({
          applyToInstallmentSiblings: payload.applyToInstallmentSiblings,
          proposal: {
            categoryOverrideId: resolveStoredCategorySelectId(payload.categoryOverrideId),
            categoryId: resolveStoredCategorySelectId(payload.annotationCategoryId),
            subCategoryId: payload.annotationSubCategoryId || null,
            labelIds: [...payload.selectedLabelIds],
            notes: payload.notes.trim() || null,
            reasoning: payload.reasoning,
          },
        }),
      });
    },
    onSuccess: async (_result, payload) => {
      toast.success(
        payload.applyToInstallmentSiblings && (payload.totalInstallments ?? 0) > 1
          ? t('transactionDetail.savedInstallments', { count: payload.totalInstallments ?? 0 })
          : t('triage.accepted'),
        {
          position: 'top-right',
          action: {
            label: t('triage.openTransaction'),
            onClick: () => {
              if (item) {
                window.open(`#/transaction/${item.entryId}`, '_blank', 'noopener');
              }
            },
          },
        },
      );
      onReviewed();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['unified-triage'] }),
        queryClient.invalidateQueries({ queryKey: ['classify-triage'] }),
        queryClient.invalidateQueries({ queryKey: ['classify-triage-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['transactions'] }),
      ]);
    },
    onError: (error: Error) => {
      toast.error(t('toast.error'), { description: error.message, duration: Infinity });
    },
  });

  const dismissMutation = useMutation({
    mutationKey: ['triage-write'],
    mutationFn: async () => {
      if (!item) {
        return;
      }
      await apiJson(`/api/classify/triage/${item.entryId}/dismiss`, { method: 'POST' });
    },
    onSuccess: async () => {
      toast.message(t('triage.skipped'), { position: 'top-right' });
      onReviewed();
      await queryClient.invalidateQueries({ queryKey: ['unified-triage'] });
      await queryClient.invalidateQueries({ queryKey: ['classify-triage'] });
      await queryClient.invalidateQueries({ queryKey: ['classify-triage-stats'] });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error'), { description: error.message, duration: Infinity });
    },
  });

  return { applyMutation, dismissMutation };
}

function useClassifyTriagePrecompute(queryClient: ReturnType<typeof useQueryClient>) {
  const { t } = useTranslation();

  return usePrecomputeBackgroundJob({
    onDone: () => {
      toast.success(t('triage.precomputeDone'));
      void queryClient.invalidateQueries({ queryKey: ['unified-triage'] });
      void queryClient.invalidateQueries({ queryKey: ['classify-triage'] });
      void queryClient.invalidateQueries({ queryKey: ['classify-triage-stats'] });
    },
    onError: (message) => {
      toast.error(t('triage.precomputeErrorTitle'), {
        description: message,
        duration: Infinity,
        classNames: { description: 'whitespace-pre-wrap break-words font-mono text-xs' },
      });
    },
    onAborted: () => {
      toast.message(t('jobs.aborted'));
    },
  });
}

function TriageProgress({
  precomputeUi,
  loadError,
}: {
  readonly precomputeUi: ReturnType<typeof usePrecomputeBackgroundJob>['uiState'];
  readonly loadError: Error | null;
}) {
  const { t } = useTranslation();

  return (
    <>
      {(precomputeUi.running ||
        precomputeUi.done ||
        precomputeUi.error ||
        precomputeUi.aborted) && (
        <PrecomputeProgressView
          running={precomputeUi.running}
          event={precomputeUi.event}
          done={precomputeUi.done}
          error={precomputeUi.error}
        />
      )}
      {loadError && (
        <p className="text-sm text-destructive">{loadError.message ?? t('toast.error')}</p>
      )}
    </>
  );
}

function TriageQueue({
  isLoading,
  item,
  transactionLoading,
  transaction,
  labelById,
  applyMutation,
  dismissMutation,
}: {
  readonly isLoading: boolean;
  readonly item: TriageItem | null;
  readonly transactionLoading: boolean;
  readonly transaction: TransactionDetailRow | null;
  readonly labelById: Record<string, LabelRecord>;
  readonly applyMutation: {
    readonly isPending: boolean;
    mutate: (payload: TriageSavePayload) => void;
  };
  readonly dismissMutation: { readonly isPending: boolean; mutate: () => void };
}) {
  return (
    <>
      <TriageLoading show={isLoading} />
      <TriageEmpty show={!isLoading && !item} />
      <TriageLoading show={item !== null && transactionLoading} />
      <TriageTransactionError show={item !== null && !transactionLoading && !transaction} />
      <TriageTransactionPanel
        item={item}
        transactionLoading={transactionLoading}
        transaction={transaction}
        labelById={labelById}
        applyMutation={applyMutation}
        dismissMutation={dismissMutation}
      />
    </>
  );
}

function TriageLoading({ show }: { readonly show: boolean }) {
  const { t } = useTranslation();
  return show ? <p className="text-sm text-muted-foreground">{t('triage.loading')}</p> : null;
}

function TriageEmpty({ show }: { readonly show: boolean }) {
  const { t } = useTranslation();
  return show ? (
    <div className="rounded-lg border border-dashed border-border p-8 text-center">
      <p className="text-sm text-muted-foreground">{t('triage.empty')}</p>
    </div>
  ) : null;
}

function TriageTransactionError({ show }: { readonly show: boolean }) {
  const { t } = useTranslation();
  return show ? <p className="text-sm text-destructive">{t('toast.error')}</p> : null;
}

function TriageTransactionPanel({
  item,
  transactionLoading,
  transaction,
  labelById,
  applyMutation,
  dismissMutation,
}: Pick<
  Parameters<typeof TriageQueue>[0],
  'item' | 'transactionLoading' | 'transaction' | 'labelById' | 'applyMutation' | 'dismissMutation'
>) {
  const busy = useIsMutating({ mutationKey: ['triage-write'] }) > 0;
  if (!item || transactionLoading || !transaction) {
    return null;
  }

  return (
    <div className="flex flex-1 flex-col rounded-lg border border-border bg-background p-4 pb-0 shadow-sm">
      <TransactionEditPanel
        transaction={transaction}
        mode="triage"
        active
        labelById={labelById}
        initialProposal={item.proposal}
        titleMeta={{ confidence: item.confidence, usedClassifier: item.usedClassifier }}
        savePending={busy}
        onDismiss={() => dismissMutation.mutate()}
        onSaved={async () => {}}
        onTriageSave={(payload) => applyMutation.mutate(payload)}
      />
    </div>
  );
}

function ClassificationReview({
  item,
  onReviewed,
}: {
  readonly item: Extract<UnifiedTriageItem, { kind: 'classification' }>;
  readonly onReviewed: () => void;
}) {
  const { i18n } = useTranslation();
  const queryClient = useQueryClient();
  const suggestion = item.suggestion;
  const { data: labelsData } = useQuery({
    queryKey: ['annotation-labels'],
    queryFn: () => apiJson<{ byId: Record<string, LabelRecord> }>('/api/annotation-labels'),
  });
  const { data, isLoading } = useQuery({
    queryKey: ['transaction-detail', suggestion.entryId, i18n.language],
    queryFn: () =>
      apiJson<{ transaction: TransactionDetailRow }>(
        withLocaleQuery(
          `/api/transactions/${encodeURIComponent(suggestion.entryId)}`,
          i18n.language,
        ),
      ),
  });
  const { applyMutation, dismissMutation } = useClassifyTriageMutations(
    suggestion,
    queryClient,
    onReviewed,
  );
  return (
    <TriageQueue
      isLoading={false}
      item={suggestion}
      transactionLoading={isLoading}
      transaction={data?.transaction ?? null}
      labelById={labelsData?.byId ?? {}}
      applyMutation={applyMutation}
      dismissMutation={dismissMutation}
    />
  );
}

export function ClassifyTriagePage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [clearPending, setClearPending] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const busy = useIsMutating({ mutationKey: ['triage-write'] }) > 0;
  const {
    uiState: precomputeUi,
    startPrecompute,
    abort,
    canAbort,
  } = useClassifyTriagePrecompute(queryClient);
  const { data, isLoading, error } = useQuery({
    queryKey: ['unified-triage'],
    queryFn: () => apiJson<{ items: UnifiedTriageItem[] }>('/api/triage/queue'),
    refetchInterval: precomputeUi.running && !busy ? 2000 : false,
  });
  const items = data?.items ?? [];
  const item = selectTriageItem(items, selectedId);
  const index = items.findIndex((entry) => entry.id === item?.id);
  const move = (id: string | null) => {
    setSelectedId(id);
    heading.current?.focus();
  };
  const advance = () => move(item ? nextTriageItemId(items, item.id) : null);
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2
            ref={heading}
            tabIndex={-1}
            className="text-lg font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          >
            {t('triage.title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('triage.queueOrder')}</p>
        </div>
        <TriagePrecomputeControls
          clearPending={clearPending}
          running={precomputeUi.running || busy}
          canAbort={canAbort}
          onClearPendingChange={setClearPending}
          onStart={() => void startPrecompute(clearPending)}
          onAbort={() => void abort()}
        />
      </div>
      <TriageProgress precomputeUi={precomputeUi} loadError={error} />
      <TriageLoading show={isLoading} />
      <TriageEmpty show={!isLoading && !error && !item} />
      {item && (
        <>
          <nav
            aria-label={t('triage.queueNavigation')}
            className="flex flex-wrap items-center gap-2 rounded border border-border p-3"
          >
            <p role="status" className="mr-auto text-sm">
              {t('triage.queueProgress', { current: index + 1, count: items.length })} ·{' '}
              {t(`triage.kinds.${item.kind}`)}
            </p>
            <button
              type="button"
              disabled={busy || items.length < 2}
              className="min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
              onClick={() => move(items[(index - 1 + items.length) % items.length]?.id ?? null)}
            >
              {t('triage.previous')}
            </button>
            <button
              type="button"
              disabled={busy || items.length < 2}
              className="min-h-11 rounded border border-border px-3 py-2 disabled:opacity-50"
              onClick={advance}
            >
              {t('triage.skipForNow')}
            </button>
          </nav>
          <p className="text-xs text-muted-foreground">{t('triage.skipSafety')}</p>
          {item.kind === 'classification' ? (
            <ClassificationReview key={item.id} item={item} onReviewed={advance} />
          ) : (
            <ReconciliationQueueItem key={item.id} item={item} onReviewed={advance} />
          )}
        </>
      )}
    </div>
  );
}
