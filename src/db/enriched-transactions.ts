import type { DatabaseSync } from 'node:sqlite';
import { resolveLocalTimeZone } from '../utils/local-date.js';
import { resolveCategoryTranslationEnabled } from '../utils/locale-resolve.js';
import { buildCategoryIndex } from './category-display.js';
import {
  type EnrichedTransaction,
  enrichTransactionRow,
  loadTransactionRowById,
} from './transaction-details.js';
import {
  listEnrichedTransactionsPage,
  parseTransactionSort,
  type TransactionWebListFilters,
} from './transaction-query.js';
import { getTransactionReconciliation } from './transaction-reconciliation.js';

export type EnrichedTransactionListResult = {
  readonly rows: ReturnType<typeof listEnrichedTransactionsPage>['rows'];
  readonly total: number;
  readonly summary: ReturnType<typeof listEnrichedTransactionsPage>['summary'];
  readonly limit: number;
  readonly offset: number;
  readonly page: number;
  readonly pageCount: number;
};

export function getEnrichedTransaction(
  db: DatabaseSync,
  transactionId: string,
  timeZone = resolveLocalTimeZone(),
  options: {
    readonly useCreditPurchaseDate?: boolean | undefined;
    readonly locale?: string | undefined;
  } = {},
):
  | (EnrichedTransaction & { reconciliation: ReturnType<typeof getTransactionReconciliation> })
  | null {
  const row = loadTransactionRowById(db, transactionId);
  if (!row) {
    return null;
  }
  const categoryIndex = buildCategoryIndex(db, {
    translateNames: resolveCategoryTranslationEnabled(options.locale),
  });
  return {
    ...enrichTransactionRow(db, row, timeZone, categoryIndex, {
      useCreditPurchaseDate: options.useCreditPurchaseDate === true,
      locale: options.locale,
    }),
    reconciliation: getTransactionReconciliation(db, transactionId),
  };
}

export function listEnrichedTransactionPage(
  db: DatabaseSync,
  filters: TransactionWebListFilters,
  options: {
    readonly limit: number;
    readonly offset: number;
    readonly sort?: string | undefined;
    readonly groupByDate?: boolean | undefined;
    readonly timeZone?: string | undefined;
    readonly locale?: string | undefined;
  },
): EnrichedTransactionListResult {
  const result = listEnrichedTransactionsPage(db, filters, {
    limit: options.limit,
    offset: options.offset,
    sort: parseTransactionSort(options.sort),
    groupByDate: options.groupByDate,
    timeZone: options.timeZone ?? resolveLocalTimeZone(),
    locale: options.locale,
  });
  return {
    rows: result.rows,
    total: result.total,
    summary: result.summary,
    limit: result.limit,
    offset: result.offset,
    page: Math.floor(options.offset / options.limit) + 1,
    pageCount: result.pageCount,
  };
}
