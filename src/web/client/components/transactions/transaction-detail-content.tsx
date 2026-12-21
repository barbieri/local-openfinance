import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { MdContentCopy, MdOpenInNew } from 'react-icons/md';
import { toast } from 'sonner';
import {
  computeForeignExchangeRate,
  isForeignCurrencyTransaction,
  transactionAccountingAmount,
} from '../../../../db/transaction-foreign-amount.js';
import { useEntityRef } from '../../hooks/use-entity-ref.js';
import { apiJson } from '../../lib/api.js';
import { withLocaleQuery } from '../../lib/api-locale.js';
import { transactionPermalinkUrl } from '../../lib/app-hash.js';
import { formatCurrencyAmount, formatDualCurrencyAmount } from '../../lib/format.js';
import { formatRelativeOrAbsoluteDate } from '../../lib/format-relative-date.js';
import { useAppNavigation } from '../../lib/navigation.js';
import {
  readPaymentDocumentsFromRawJson,
  readTransactionCardNumber,
} from '../../lib/payment-document.js';
import { CategoryPathBadge } from '../categories/CategoryPathBadge.js';
import type { CategoryPresentation } from '../categories/category-badge-presentation.js';
import { Confidence } from '../format/Confidence.js';
import { FormattedDate, FormattedDateTime } from '../format/dates.js';
import { ForeignCurrencyAmount } from '../format/ForeignCurrencyAmount.js';
import { FormattedCurrency } from '../format/FormattedCurrency.js';
import { ActionIconButton } from '../ui/EditIconButton.js';
import { DuplicateRelations } from './DuplicateRelations.js';
import { PaymentDocumentFields } from './PaymentDocumentFields.js';
import { TransactionClassificationForm } from './TransactionClassificationForm.js';
import type { TransferRelatedLeg } from './TransferLinkTooltip.js';
import { TransferProposalDetails } from './TransferProposalDetails.js';
import type { TransactionDetailRow } from './transaction-detail-types.js';
import type { TransferPairProposal } from './transfer-proposal.js';

function formatTransactionRawJson(rawJson: string): string {
  try {
    return JSON.stringify(JSON.parse(rawJson), null, 2);
  } catch {
    return rawJson;
  }
}

function DetailField({
  label,
  children,
}: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-baseline gap-2">
      <span className="shrink-0 text-xs font-medium uppercase text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

function DeletedTransactionBanner({ transaction }: { readonly transaction: TransactionDetailRow }) {
  const { t } = useTranslation();
  if (!transaction.deleted_at) {
    return null;
  }
  return (
    <section className="rounded-md border border-destructive/50 bg-destructive/10 p-3 text-destructive">
      <h3 className="font-semibold">{t('softDelete.deletedBanner')}</h3>
      <p className="mt-1 text-sm">
        {t('softDelete.deletedAt')} <FormattedDateTime value={transaction.deleted_at} />
      </p>
      {transaction.delete_reason ? (
        <p className="mt-1 text-sm">
          {t('softDelete.deletedReason', { reason: transaction.delete_reason })}
        </p>
      ) : null}
    </section>
  );
}

function resolveBillLinkSourceLabel(
  source: string | null | undefined,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  switch (source) {
    case 'transaction_metadata':
      return t('transactionDetail.billLinkMetadata');
    case 'manual':
      return t('transactionDetail.billLinkManual');
    case 'inferred':
      return t('transactionDetail.billLinkInferred');
    default:
      return source ?? '—';
  }
}

function CreditCardBillSection({
  transaction,
  active,
  onBillLinkSaved,
}: {
  readonly transaction: TransactionDetailRow;
  readonly active: boolean;
  readonly onBillLinkSaved: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const creditCard = transaction.credit_card;

  const { data: billsData } = useQuery({
    queryKey: ['credit-card-bills'],
    queryFn: () => apiJson<{ rows: Record<string, unknown>[] }>('/api/credit-card-bills'),
    enabled: active && creditCard != null,
  });

  const accountBills = useMemo(
    () =>
      (billsData?.rows ?? [])
        .filter((bill) => String(bill['account_id']) === transaction.account_id)
        .toSorted((a, b) => String(b['due_date'] ?? '').localeCompare(String(a['due_date'] ?? ''))),
    [billsData?.rows, transaction.account_id],
  );

  const billLinkMutation = useMutation({
    mutationFn: (billId: string) =>
      apiJson<{ transaction: TransactionDetailRow }>(
        `/api/transactions/${transaction.id}/bill-link`,
        {
          method: 'POST',
          body: JSON.stringify({ billId }),
        },
      ),
    onSuccess: async (result) => {
      toast.success(t('transactionDetail.billLinkSaved'));
      queryClient.setQueryData(['transaction', transaction.id], result.transaction);
      await queryClient.invalidateQueries({ queryKey: ['transactions'] });
      await onBillLinkSaved();
    },
    onError: (error: Error) => {
      toast.error(t('toast.error'), { description: error.message, duration: Infinity });
    },
  });

  if (!creditCard) {
    return null;
  }

  const billDueDate = creditCard.bill_due_date?.slice(0, 10) ?? null;

  return (
    <section className="space-y-2 rounded-md border border-border p-3">
      <h3 className="font-medium">{t('transactionDetail.creditCardBill')}</h3>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        {billDueDate ? (
          <DetailField label={t('columns.dueDate')}>
            <FormattedDate value={billDueDate} />
          </DetailField>
        ) : null}
        {creditCard.bill_link_source ? (
          <DetailField label={t('transactionDetail.billLinkSource')}>
            {resolveBillLinkSourceLabel(creditCard.bill_link_source, t)}
          </DetailField>
        ) : null}
        {creditCard.can_change_bill_link && !transaction.deleted_at && accountBills.length > 0 ? (
          <label className="flex min-w-[12rem] flex-col gap-1 text-sm">
            <span className="text-xs font-medium uppercase text-muted-foreground">
              {t('transactionDetail.changeBill')}
            </span>
            <select
              className="rounded border border-input bg-background px-2 py-1 text-sm"
              value={creditCard.bill_id ?? ''}
              disabled={billLinkMutation.isPending}
              onChange={(e) => {
                const billId = e.target.value;
                if (billId && billId !== creditCard.bill_id) {
                  billLinkMutation.mutate(billId);
                }
              }}
            >
              <option value="">{t('filters.allBills')}</option>
              {accountBills.map((bill) => {
                const dueDate = String(bill['due_date'] ?? '').slice(0, 10);
                return (
                  <option key={String(bill['id'])} value={String(bill['id'])}>
                    {dueDate || String(bill['id'])}
                  </option>
                );
              })}
            </select>
          </label>
        ) : null}
      </div>
    </section>
  );
}

type InstallmentPlanFirstTransaction = {
  readonly id: string;
  readonly local_date: string;
  readonly occurred_at: string;
  readonly amount_cents: number;
  readonly account_type?: string;
  readonly amount_in_account_currency_cents: number;
  readonly currency: string;
  readonly account_currency: string;
  readonly description: string | null;
  readonly display_description: string | null;
  readonly category_presentation: CategoryPresentation | null;
};

function InstallmentPlanTotalAmount({
  totalAmountCents,
  currency,
}: {
  readonly totalAmountCents: number;
  readonly currency: string;
}) {
  const { t } = useTranslation();

  return (
    <>
      {t('transactionDetail.installmentTotal')}{' '}
      <FormattedCurrency amountCents={totalAmountCents} currency={currency} />
    </>
  );
}

function InstallmentFirstInstallmentHeader({
  firstInstallment,
  onOpenTransaction,
}: {
  readonly firstInstallment: InstallmentPlanFirstTransaction;
  readonly onOpenTransaction?: (transactionId: string) => void | Promise<void>;
}) {
  const { t } = useTranslation();

  return (
    <>
      {t('transactionDetail.firstInstallmentDate')}{' '}
      <FormattedDate value={firstInstallment.local_date} />
      {onOpenTransaction ? (
        <>
          {' · '}
          <button
            type="button"
            className="text-xs text-foreground underline-offset-2 hover:underline"
            onClick={() => void onOpenTransaction(firstInstallment.id)}
          >
            {t('transactionDetail.viewFirstInstallment')}
          </button>
        </>
      ) : null}
    </>
  );
}

function InstallmentFirstInstallmentDetails({
  firstInstallment,
}: {
  readonly firstInstallment: InstallmentPlanFirstTransaction;
}) {
  const { t } = useTranslation();

  return (
    <details className="rounded bg-muted/40 p-2">
      <summary className="cursor-pointer text-sm font-medium">
        {t('transactionDetail.firstInstallmentDetails')}
      </summary>
      <div className="mt-2 space-y-1 text-sm">
        <DetailField label={t('columns.date')}>
          <FormattedDate value={firstInstallment.local_date} />
        </DetailField>
        <DetailField label={t('columns.amount')}>
          <ForeignCurrencyAmount
            accountType={firstInstallment.account_type}
            amountCents={firstInstallment.amount_cents}
            currency={firstInstallment.currency}
            accountCurrency={firstInstallment.account_currency}
            amountInAccountCurrencyCents={firstInstallment.amount_in_account_currency_cents}
          />
        </DetailField>
        <DetailField label={t('columns.category')}>
          {firstInstallment.category_presentation ? (
            <CategoryPathBadge presentation={firstInstallment.category_presentation} />
          ) : (
            '—'
          )}
        </DetailField>
        <DetailField label={t('columns.description')}>
          {firstInstallment.display_description ?? firstInstallment.description ?? '—'}
        </DetailField>
      </div>
    </details>
  );
}

function InstallmentPlanDateLine({
  purchaseDate,
  firstInstallment,
  onOpenTransaction,
  isPending,
  isError,
}: {
  readonly purchaseDate?: string | null;
  readonly firstInstallment: InstallmentPlanFirstTransaction | null | undefined;
  readonly onOpenTransaction?: (transactionId: string) => void | Promise<void>;
  readonly isPending: boolean;
  readonly isError: boolean;
}) {
  const { t } = useTranslation();
  const purchaseDateLabel = purchaseDate?.slice(0, 10) ?? null;

  if (purchaseDateLabel) {
    return (
      <>
        {t('columns.purchaseDate')}: <FormattedDate value={purchaseDateLabel} />
        {firstInstallment && onOpenTransaction ? (
          <>
            {' · '}
            <button
              type="button"
              className="text-xs text-foreground underline-offset-2 hover:underline"
              onClick={() => void onOpenTransaction(firstInstallment.id)}
            >
              {t('transactionDetail.viewFirstInstallment')}
            </button>
          </>
        ) : null}
      </>
    );
  }

  if (isPending) {
    return <>…</>;
  }

  if (isError || !firstInstallment) {
    return null;
  }

  return (
    <InstallmentFirstInstallmentHeader
      firstInstallment={firstInstallment}
      onOpenTransaction={onOpenTransaction}
    />
  );
}

function InstallmentPlanSummary({
  transactionId,
  installmentNumber,
  totalInstallments,
  amountInAccountCurrencyCents,
  accountCurrency,
  purchaseDate,
  purchaseTotalCents,
  onOpenTransaction,
  enabled = true,
  locale,
}: {
  readonly transactionId: string;
  readonly installmentNumber: number;
  readonly totalInstallments: number;
  readonly amountInAccountCurrencyCents: number;
  readonly accountCurrency: string;
  readonly purchaseDate?: string | null;
  readonly purchaseTotalCents?: number | null;
  readonly onOpenTransaction?: (transactionId: string) => void | Promise<void>;
  readonly enabled?: boolean;
  readonly locale: string;
}) {
  const { t } = useTranslation();
  const { data, isPending, isError } = useQuery({
    queryKey: ['installment-plan', transactionId, locale],
    queryFn: () =>
      apiJson<{
        plan: {
          readonly firstInstallment: InstallmentPlanFirstTransaction | null;
        } | null;
      }>(withLocaleQuery(`/api/transactions/${transactionId}/installment-plan`, locale)),
    enabled: enabled !== false && installmentNumber > 1 && totalInstallments > 1,
  });

  const firstInstallment = data?.plan?.firstInstallment;
  const totalAmountCents = purchaseTotalCents ?? amountInAccountCurrencyCents * totalInstallments;

  return (
    <section className="space-y-2 rounded-md border border-border p-3">
      <h3 className="font-medium">
        {t('transactionDetail.installmentPlan', {
          current: installmentNumber,
          total: totalInstallments,
        })}
      </h3>
      <p className="text-sm text-muted-foreground">
        <InstallmentPlanTotalAmount
          totalAmountCents={totalAmountCents}
          currency={accountCurrency}
        />
        {' · '}
        <InstallmentPlanDateLine
          purchaseDate={purchaseDate}
          firstInstallment={firstInstallment}
          onOpenTransaction={onOpenTransaction}
          isPending={isPending}
          isError={isError}
        />
      </p>
      {!isPending && firstInstallment ? (
        <InstallmentFirstInstallmentDetails firstInstallment={firstInstallment} />
      ) : null}
    </section>
  );
}

function ForeignCurrencyDetails({ transaction }: { readonly transaction: TransactionDetailRow }) {
  const { t, i18n } = useTranslation();
  const hasForeignAmount = isForeignCurrencyTransaction(
    transaction.currency,
    transaction.account_currency,
  );

  const exchangeRateLabel = useMemo(() => {
    if (!hasForeignAmount) {
      return null;
    }
    const accountAmountCents = transactionAccountingAmount(
      transaction.amount_in_account_currency_cents,
      transaction.account_type,
    );
    const exchangeRate = computeForeignExchangeRate(transaction.amount_cents, accountAmountCents);
    if (exchangeRate === null) {
      return null;
    }
    const formattedRate = Intl.NumberFormat(i18n.language, {
      minimumFractionDigits: 4,
      maximumFractionDigits: 4,
    }).format(exchangeRate);
    return `1 ${transaction.currency} = ${formattedRate} ${transaction.account_currency}`;
  }, [
    hasForeignAmount,
    i18n.language,
    transaction.account_currency,
    transaction.account_type,
    transaction.amount_cents,
    transaction.amount_in_account_currency_cents,
    transaction.currency,
  ]);

  if (!hasForeignAmount) {
    return null;
  }

  const accountAmountCents = transactionAccountingAmount(
    transaction.amount_in_account_currency_cents,
    transaction.account_type,
  );

  return (
    <p className="rounded-md border border-border p-3 text-sm">
      <span className="mr-2 font-medium">{t('transactionDetail.foreignCurrency')}</span>
      <FormattedCurrency
        amountCents={transactionAccountingAmount(
          transaction.amount_cents,
          transaction.account_type,
        )}
        currency={transaction.currency}
      />
      <span className="mx-2 text-muted-foreground">→</span>
      <FormattedCurrency amountCents={accountAmountCents} currency={transaction.account_currency} />
      {exchangeRateLabel ? (
        <span className="ml-2 text-muted-foreground">· {exchangeRateLabel}</span>
      ) : null}
    </p>
  );
}

function LinkedTransferSummary({ related }: { readonly related: TransferRelatedLeg | null }) {
  const { t, i18n } = useTranslation();
  if (!related) {
    return null;
  }

  const amountLabel = isForeignCurrencyTransaction(related.currency, related.account_currency)
    ? formatDualCurrencyAmount(
        transactionAccountingAmount(related.amount_cents, related.account_type),
        related.currency,
        related.account_currency,
        transactionAccountingAmount(related.amount_in_account_currency_cents, related.account_type),
        i18n.language,
        { signed: true },
      )
    : formatCurrencyAmount(
        transactionAccountingAmount(related.amount_in_account_currency_cents, related.account_type),
        related.account_currency,
        i18n.language,
        { signed: true },
      );
  const dateLabel = formatRelativeOrAbsoluteDate(related.occurred_at, i18n.language);

  return (
    <div className="space-y-1 rounded bg-muted/40 p-2">
      <div className="font-medium">{related.account_display_name}</div>
      <div className="text-muted-foreground">
        {dateLabel} · {amountLabel}
      </div>
      <div>{related.merchant_name ?? related.display_name}</div>
      {related.description && <div className="text-muted-foreground">{related.description}</div>}
      {related.category_presentation && (
        <CategoryPathBadge presentation={related.category_presentation} />
      )}
      <div className="text-xs text-muted-foreground">
        {t('transfers.role')}: {related.role.replace(/_/g, ' ')}
      </div>
    </div>
  );
}

export type TransactionEditTitleMeta = {
  readonly confidence: number | null;
  readonly usedClassifier: boolean;
};

function TransactionPermalinkControls({ transactionId }: { readonly transactionId: string }) {
  const { t } = useTranslation();
  const { transactionId: routeTransactionId, openTransactionPermalink } = useAppNavigation();
  const onPermalink = routeTransactionId === transactionId;

  return (
    <span className="inline-flex items-center gap-0.5">
      <ActionIconButton
        label={t('transactionPermalink.copyLink')}
        onClick={() => {
          void navigator.clipboard.writeText(transactionPermalinkUrl(transactionId)).then(
            () => {
              toast.success(t('transactionPermalink.linkCopied'));
            },
            () => {
              toast.error(t('toast.error'));
            },
          );
        }}
      >
        <MdContentCopy className="size-4" />
      </ActionIconButton>
      {onPermalink ? null : (
        <ActionIconButton
          label={t('transactionPermalink.open')}
          onClick={() => openTransactionPermalink(transactionId)}
        >
          <MdOpenInNew className="size-4" />
        </ActionIconButton>
      )}
    </span>
  );
}

function TransactionTitlePrimaryRow({
  transaction,
  account,
  accountLoading,
  cardNumber,
  installmentNumber,
  totalInstallments,
  purchaseDate,
}: {
  readonly transaction: TransactionDetailRow;
  readonly account: Record<string, unknown> | null | undefined;
  readonly accountLoading: boolean;
  readonly cardNumber: string | null;
  readonly installmentNumber: number | null;
  readonly totalInstallments: number | null;
  readonly purchaseDate: string | null;
}) {
  const showInstallmentTitle =
    installmentNumber !== null && totalInstallments !== null && totalInstallments > 1;

  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <FormattedDateTime value={transaction.display_occurred_at ?? transaction.occurred_at} />
      {showInstallmentTitle ? (
        <span className="text-muted-foreground tabular-nums">
          ({installmentNumber}/{totalInstallments}
          {purchaseDate ? (
            <>
              {' @ '}
              <FormattedDate value={purchaseDate} />
            </>
          ) : null}
          )
        </span>
      ) : null}
      <ForeignCurrencyAmount
        amountCents={transactionAccountingAmount(
          transaction.amount_cents,
          transaction.account_type,
        )}
        currency={transaction.currency}
        accountCurrency={transaction.account_currency}
        amountInAccountCurrencyCents={transactionAccountingAmount(
          transaction.amount_in_account_currency_cents,
          transaction.account_type,
        )}
      />
      <span>
        {accountLoading
          ? '…'
          : String(account?.display_name ?? account?.name ?? transaction.account_id)}
        {cardNumber ? <span className="ml-2 text-muted-foreground">{cardNumber}</span> : null}
      </span>
      <TransactionPermalinkControls transactionId={transaction.id} />
    </span>
  );
}

function TransactionTitleMeta({ meta }: { readonly meta: TransactionEditTitleMeta | undefined }) {
  const { t } = useTranslation();
  if (!meta) {
    return null;
  }

  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-normal text-muted-foreground">
      {meta.confidence !== null && (
        <span>
          {t('triage.confidence')}: <Confidence value={meta.confidence} />
        </span>
      )}
      {meta.usedClassifier && <span>{t('triage.usedClassifier')}</span>}
    </span>
  );
}

export function TransactionEditTitle({
  transaction,
  meta,
}: {
  readonly transaction: TransactionDetailRow;
  readonly meta?: TransactionEditTitleMeta;
}) {
  const { entity: account, isLoading: accountLoading } = useEntityRef(
    'accounts',
    transaction.account_id,
  );
  const cardNumber = useMemo(
    () => readTransactionCardNumber(transaction.raw_json, account),
    [account, transaction.raw_json],
  );
  const installmentNumber =
    transaction.installment_number ?? transaction.credit_card?.installment_number ?? null;
  const totalInstallments =
    transaction.total_installments ?? transaction.credit_card?.total_installments ?? null;
  const purchaseDate = transaction.credit_card?.purchase_date?.slice(0, 10) ?? null;

  return (
    <span className="flex flex-col gap-1">
      <TransactionTitlePrimaryRow
        transaction={transaction}
        account={account}
        accountLoading={accountLoading}
        cardNumber={cardNumber}
        installmentNumber={installmentNumber}
        totalInstallments={totalInstallments}
        purchaseDate={purchaseDate}
      />
      <TransactionTitleMeta meta={meta} />
    </span>
  );
}

export type TransactionDetailContentProps = {
  readonly transaction: TransactionDetailRow;
  readonly active: boolean;
  readonly locale: string;
  readonly assistReasoning: string | null;
  readonly categoryOverrideId: string;
  readonly onCategoryOverrideIdChange: (value: string) => void;
  readonly annotationCategoryId: string;
  readonly onAnnotationCategoryIdChange: (value: string) => void;
  readonly annotationSubCategoryId: string;
  readonly onAnnotationSubCategoryIdChange: (value: string) => void;
  readonly selectedLabelIds: readonly string[];
  readonly onSelectedLabelIdsChange: (value: readonly string[]) => void;
  readonly notes: string;
  readonly onNotesChange: (value: string) => void;
  readonly onBillLinkSaved: () => void | Promise<void>;
  readonly onOpenTransaction?: (transactionId: string) => void | Promise<void>;
  readonly onUnlinkTransfer: (groupId: string) => void;
  readonly unlinkPending: boolean;
};

function PendingTransferSection({
  transactionId,
  linked,
}: {
  readonly transactionId: string;
  readonly linked: boolean;
}) {
  const { t } = useTranslation();
  const { data, error } = useQuery({
    queryKey: ['transfer-suggestion', transactionId],
    enabled: !linked,
    queryFn: () =>
      apiJson<{ suggestions?: TransferPairProposal[]; suggestion?: TransferPairProposal | null }>(
        `/api/transfers/suggestions/${transactionId}`,
      ),
  });
  const queryClient = useQueryClient();
  const confirmTransfer = useMutation({
    mutationFn: (pair: TransferPairProposal) =>
      apiJson('/api/transfers/confirm', {
        method: 'POST',
        body: JSON.stringify({ pairs: [pair] }),
      }),
    onSuccess: async () => {
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
      void queryClient.invalidateQueries({ queryKey: ['transfer-suggestion'] });
      await queryClient.invalidateQueries({ queryKey: ['transaction-detail'] });
    },
    onError: (error: Error) => {
      toast.error(t('toast.error'), { description: error.message, duration: Infinity });
    },
  });
  const suggestions = data?.suggestions ?? (data?.suggestion ? [data.suggestion] : []);
  if (linked) return null;
  if (error)
    return (
      <p role="alert">
        {t('transferEvidence.error')}: {error.message}
      </p>
    );
  if (suggestions.length === 0) return null;
  return (
    <section className="space-y-2 rounded-md border border-primary/40 bg-primary/5 p-3">
      <h3 className="font-medium">{t('transactionDetail.pendingTransfer')}</h3>
      <p className="text-sm text-muted-foreground">
        {t('transactionDetail.pendingTransferDescription')}
      </p>
      {suggestions.map((suggestion) => (
        <div
          key={`${suggestion.source.id}:${suggestion.destination.id}`}
          className="space-y-2 rounded border border-border bg-background p-3"
        >
          <TransferProposalDetails proposal={suggestion} />
          <button
            type="button"
            className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground disabled:opacity-50"
            disabled={confirmTransfer.isPending}
            onClick={() => confirmTransfer.mutate(suggestion)}
          >
            {t('transactionDetail.confirmTransfer')}
          </button>
        </div>
      ))}
    </section>
  );
}

function LinkedTransferSection({
  transaction,
  onUnlinkTransfer,
  unlinkPending,
}: Pick<TransactionDetailContentProps, 'transaction' | 'onUnlinkTransfer' | 'unlinkPending'>) {
  const { t } = useTranslation();
  const related = transaction.transfer_group?.related;
  if (!related) {
    return null;
  }

  return (
    <section className="space-y-2 rounded-md border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">{t('transactionDetail.linkedTransfer')}</h3>
        {!transaction.deleted_at ? (
          <button
            type="button"
            className="rounded border border-border px-2 py-0.5 text-xs hover:bg-accent"
            disabled={unlinkPending}
            onClick={() => onUnlinkTransfer(transaction.transfer_group?.id ?? '')}
          >
            {t('transactionDetail.unlink')}
          </button>
        ) : null}
      </div>
      <LinkedTransferSummary related={related} />
    </section>
  );
}

function TransactionMerchantFields({
  transaction,
}: {
  readonly transaction: TransactionDetailRow;
}) {
  const { t } = useTranslation();

  return (
    <>
      <DetailField label={t('columns.merchant')}>
        {transaction.merchant_detail?.business_name ??
          transaction.merchant_name ??
          transaction.display_name}
      </DetailField>
      {transaction.merchant_detail?.business_name &&
      transaction.merchant_name &&
      transaction.merchant_detail.business_name !== transaction.merchant_name ? (
        <DetailField label={t('columns.description')}>{transaction.merchant_name}</DetailField>
      ) : null}
      <DetailField label={t('columns.description')}>
        {transaction.display_description ?? transaction.description ?? '—'}
      </DetailField>
    </>
  );
}

function TransactionPaymentFields({ transaction }: { readonly transaction: TransactionDetailRow }) {
  const { t } = useTranslation();
  const paymentDocuments = useMemo(
    () => readPaymentDocumentsFromRawJson(transaction.raw_json),
    [transaction.raw_json],
  );

  return (
    <>
      {transaction.credit_card?.payee_mcc != null || transaction.credit_card?.payee_mcc_name ? (
        <DetailField label={t('columns.mcc')}>
          {transaction.credit_card.payee_mcc_name ?? '—'}
          {transaction.credit_card.payee_mcc != null ? (
            <span className="text-muted-foreground"> ({transaction.credit_card.payee_mcc})</span>
          ) : null}
        </DetailField>
      ) : null}
      {transaction.credit_card?.purchase_date ? (
        <DetailField label={t('columns.purchaseDate')}>
          <FormattedDate value={transaction.credit_card.purchase_date.slice(0, 10)} />
        </DetailField>
      ) : null}
      {paymentDocuments.receiverName &&
      !paymentDocuments.receiver &&
      paymentDocuments.receiverName !== transaction.merchant_name ? (
        <DetailField label={t('transactionDetail.receiverName')}>
          {paymentDocuments.receiverName}
        </DetailField>
      ) : null}
      <PaymentDocumentFields payer={paymentDocuments.payer} receiver={paymentDocuments.receiver} />
    </>
  );
}

function TransactionDetailFields({ transaction }: { readonly transaction: TransactionDetailRow }) {
  return (
    <section className="min-w-0 space-y-1">
      <TransactionMerchantFields transaction={transaction} />
      <TransactionPaymentFields transaction={transaction} />
    </section>
  );
}

function InstallmentPlanSection({
  transaction,
  active,
  locale,
  onOpenTransaction,
}: Pick<TransactionDetailContentProps, 'transaction' | 'active' | 'locale' | 'onOpenTransaction'>) {
  const installmentNumber = transaction.installment_number;
  const totalInstallments = transaction.total_installments;
  if (
    installmentNumber === null ||
    totalInstallments === null ||
    totalInstallments <= 1 ||
    installmentNumber <= 1
  ) {
    return null;
  }

  return (
    <InstallmentPlanSummary
      transactionId={transaction.id}
      installmentNumber={installmentNumber}
      totalInstallments={totalInstallments}
      amountInAccountCurrencyCents={transactionAccountingAmount(
        transaction.amount_in_account_currency_cents,
        transaction.account_type,
      )}
      accountCurrency={transaction.account_currency}
      purchaseDate={transaction.credit_card?.purchase_date}
      purchaseTotalCents={
        transaction.credit_card?.purchase_total_cents == null
          ? null
          : transactionAccountingAmount(
              transaction.credit_card.purchase_total_cents,
              transaction.account_type,
            )
      }
      onOpenTransaction={onOpenTransaction}
      enabled={active}
      locale={locale}
    />
  );
}

function EditableTransactionDetails({
  transaction,
  active,
  categoryOverrideId,
  onCategoryOverrideIdChange,
  annotationCategoryId,
  onAnnotationCategoryIdChange,
  annotationSubCategoryId,
  onAnnotationSubCategoryIdChange,
  selectedLabelIds,
  onSelectedLabelIdsChange,
  notes,
  onNotesChange,
}: Pick<
  TransactionDetailContentProps,
  | 'transaction'
  | 'active'
  | 'categoryOverrideId'
  | 'onCategoryOverrideIdChange'
  | 'annotationCategoryId'
  | 'onAnnotationCategoryIdChange'
  | 'annotationSubCategoryId'
  | 'onAnnotationSubCategoryIdChange'
  | 'selectedLabelIds'
  | 'onSelectedLabelIdsChange'
  | 'notes'
  | 'onNotesChange'
>) {
  if (transaction.deleted_at) {
    return null;
  }

  return (
    <>
      <TransactionClassificationForm
        transaction={transaction}
        categoryOverrideId={categoryOverrideId}
        onCategoryOverrideIdChange={onCategoryOverrideIdChange}
        annotationCategoryId={annotationCategoryId}
        onAnnotationCategoryIdChange={onAnnotationCategoryIdChange}
        annotationSubCategoryId={annotationSubCategoryId}
        onAnnotationSubCategoryIdChange={onAnnotationSubCategoryIdChange}
        selectedLabelIds={selectedLabelIds}
        onSelectedLabelIdsChange={onSelectedLabelIdsChange}
        notes={notes}
        onNotesChange={onNotesChange}
        enabled={active}
      />
      <PendingTransferSection
        transactionId={transaction.id}
        linked={Boolean(transaction.transfer_group)}
      />
    </>
  );
}

export function TransactionDetailContent(props: TransactionDetailContentProps) {
  const { t } = useTranslation();
  const { transaction } = props;

  return (
    <div className="min-w-0 space-y-4 text-sm">
      <DeletedTransactionBanner transaction={transaction} />
      <DuplicateRelations transaction={transaction} />
      <TransactionDetailFields transaction={transaction} />
      {props.assistReasoning ? (
        <p className="rounded bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          {props.assistReasoning}
        </p>
      ) : null}
      <ForeignCurrencyDetails transaction={transaction} />
      <CreditCardBillSection
        transaction={transaction}
        active={props.active}
        onBillLinkSaved={props.onBillLinkSaved}
      />
      <InstallmentPlanSection
        transaction={transaction}
        active={props.active}
        locale={props.locale}
        onOpenTransaction={props.onOpenTransaction}
      />
      <EditableTransactionDetails {...props} />
      <LinkedTransferSection
        transaction={transaction}
        onUnlinkTransfer={props.onUnlinkTransfer}
        unlinkPending={props.unlinkPending}
      />
      <details className="rounded-md border border-border p-3">
        <summary className="cursor-pointer font-medium">{t('classify.rawJson')}</summary>
        <pre className="mt-2 max-h-64 overflow-auto rounded bg-muted p-2 text-xs">
          {formatTransactionRawJson(transaction.raw_json)}
        </pre>
      </details>
    </div>
  );
}
