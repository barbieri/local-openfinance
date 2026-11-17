import { allSql } from '../db/sqlite-query.js';
import { toLocalDateKey } from '../utils/local-date.js';
import { shiftLocalDateKeyMonths } from './period.js';
import {
  type BankCashEvidence,
  buildRedemptionTransferCandidates,
  type LinkedBankTransfer,
} from './redemption-transfer-context.js';
import { formatMoney } from './report-analysis-helpers.js';
import {
  defineIntelligenceTool,
  MAX_LIST_ITEMS,
  MAX_LIST_OFFSET,
  optionalInteger,
  readToolArguments,
  requireAllowedArguments,
} from './tool-contract.js';

type InvestmentActivity = {
  readonly id: string;
  readonly investmentId: string;
  readonly name: string;
  readonly code: string | null;
  readonly investmentType: string | null;
  readonly investmentSubtype: string | null;
  readonly date: string;
  readonly type: string | null;
  readonly amountCents: number | null;
  readonly currency: string;
  readonly quantity: number | null;
  readonly description: string | null;
  readonly movementType: string | null;
  readonly tradeDate: string | null;
  readonly providerValue: string | null;
  readonly providerNetAmount: string | null;
  readonly providerIncomeTax: string | null;
  readonly providerIof: string | null;
  readonly syncedAt: string;
};

type ActivitySummary = {
  readonly currency: string;
  readonly movementKind: 'purchase' | 'distribution' | 'redemption' | 'unclassified';
  readonly investmentType: string | null;
  readonly investmentSubtype: string | null;
  readonly count: number;
  readonly knownAmounts: number;
  readonly amountCents: number | null;
  readonly instruments: string;
};

export const INVESTMENT_ACTIVITY_TOOLS = {
  investment_activity: defineIntelligenceTool({
    description:
      'Page investment movements in the report period, including provider descriptions, trade dates, quantity and net amount. SELL can mean a distribution, not a sale. Connection-level investments are unavailable for account-scoped reports. Provider dates are trade calendar dates, not bank cash-flow dates.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_ITEMS },
        offset: { type: 'integer', minimum: 0, maximum: MAX_LIST_OFFSET },
      },
    },
    parse: (input) => {
      const args = readToolArguments(input);
      requireAllowedArguments(args, ['limit', 'offset']);
      return {
        limit: optionalInteger(args, 'limit', MAX_LIST_ITEMS, 1, MAX_LIST_ITEMS),
        offset: optionalInteger(args, 'offset', 0, 0, MAX_LIST_OFFSET),
      };
    },
    execute: ({ db, scope, resolved }, { limit, offset }) => {
      if (scope.report.accountIds.length > 0)
        return { availability: 'excluded-account-scope', rows: [], total: 0, truncated: false };
      const from = `FROM investment_transactions t JOIN investments i ON i.id = t.investment_id WHERE i.deleted_at IS NULL AND substr(t.occurred_at,1,10) BETWEEN ? AND ?`;
      const parameters = [scope.period.start, scope.period.end];
      const summary = allSql<ActivitySummary>(
        db,
        `SELECT t.currency,
        CASE
          WHEN t.type = 'SELL' AND lower(trim(json_extract(t.raw_json, '$.description'))) = 'rendimento' THEN 'distribution'
          WHEN t.type = 'BUY' THEN 'purchase'
          WHEN t.type = 'SELL' AND i.type = 'FIXED_INCOME' THEN 'redemption'
          ELSE 'unclassified'
        END AS movementKind,
        i.type AS investmentType, i.subtype AS investmentSubtype,
        count(*) AS count, count(t.amount_cents) AS knownAmounts,
        sum(t.amount_cents) AS amountCents,
        group_concat(DISTINCT coalesce(i.code, i.name)) AS instruments
        ${from} GROUP BY t.currency, movementKind, i.type, i.subtype
        ORDER BY t.currency, movementKind, i.type, i.subtype`,
        ...parameters,
      );
      const total = summary.reduce((sum, group) => sum + group.count, 0);
      const rows = allSql<InvestmentActivity>(
        db,
        `SELECT t.id, i.id AS investmentId, i.name, i.code, i.type AS investmentType, i.subtype AS investmentSubtype, t.occurred_at AS date, t.type, t.amount_cents AS amountCents, t.currency, t.quantity,
        json_extract(t.raw_json,'$.description') AS description,
        json_extract(t.raw_json,'$.movementType') AS movementType,
        json_extract(t.raw_json,'$.tradeDate') AS tradeDate,
        CAST(json_extract(t.raw_json,'$.value') AS TEXT) AS providerValue,
        CAST(json_extract(t.raw_json,'$.netAmount') AS TEXT) AS providerNetAmount,
        CAST(json_extract(t.raw_json,'$.expenses.incomeTax') AS TEXT) AS providerIncomeTax,
        CAST(json_extract(t.raw_json,'$.expenses.iof') AS TEXT) AS providerIof,
        t.synced_at AS syncedAt ${from} ORDER BY t.occurred_at DESC, t.id LIMIT ? OFFSET ?`,
        ...parameters,
        limit,
        offset,
      );
      db.function('lof_investment_transfer_date', { deterministic: true }, (value) =>
        toLocalDateKey(String(value), scope.timeZone),
      );
      const base = resolved.config.web.publicBaseUrl?.replace(/\/+$/u, '');
      const linkedTransfers = allSql<Omit<LinkedBankTransfer, 'href'>>(
        db,
        `SELECT t.id, t.account_id AS accountId, t.status, coalesce(al.name,a.name) AS account,
          lof_investment_transfer_date(t.occurred_at) AS date, t.amount_cents AS amountCents,
          t.currency, g.id AS groupId, g.kind
          FROM transactions t JOIN accounts a ON a.id=t.account_id
          LEFT JOIN account_labels al ON al.account_id=a.id
          JOIN transfer_group_members m ON m.entry_type='transaction' AND m.entry_id=t.id
          JOIN transfer_groups g ON g.id=m.group_id
          WHERE t.deleted_at IS NULL AND a.type='BANK'
            AND t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical=0)
            AND g.kind IN ('internal_transfer','investment_funding')
            AND lof_investment_transfer_date(t.occurred_at) BETWEEN ? AND ?
          ORDER BY abs(t.amount_cents) DESC, t.id LIMIT 101`,
        scope.period.start,
        scope.period.end,
      ).map((row) => ({
        ...row,
        href: `${base ? `${base}/` : ''}#/transaction/${encodeURIComponent(row.id)}`,
      }));
      const bankRedemptionSettlements = allSql<
        Omit<BankCashEvidence, 'href'> & { description: string | null }
      >(
        db,
        `SELECT t.id, t.account_id AS accountId, coalesce(al.name,a.name) AS account,
          lof_investment_transfer_date(t.occurred_at) AS date,
          t.amount_cents AS amountCents, t.currency, t.description, t.status
          FROM transactions t JOIN accounts a ON a.id=t.account_id
          LEFT JOIN account_labels al ON al.account_id=a.id
          WHERE t.deleted_at IS NULL AND a.type='BANK'
            AND t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical=0)
            AND t.payment_type='RESGATE_APLIC_FINANCEIRA' AND t.amount_cents>0
            AND lof_investment_transfer_date(t.occurred_at) BETWEEN ? AND ?
          ORDER BY t.amount_cents DESC, t.id LIMIT 101`,
        scope.period.start,
        scope.period.end,
      ).map((row) => ({
        ...row,
        href: `${base ? `${base}/` : ''}#/transaction/${encodeURIComponent(row.id)}`,
      }));
      return {
        availability: 'included',
        period: scope.period,
        total,
        offset,
        cap: limit,
        truncated: offset + rows.length < total,
        summary,
        linkedTransfers,
        bankRedemptionSettlements,
        redemptionTransferCandidates: buildRedemptionTransferCandidates(
          bankRedemptionSettlements,
          linkedTransfers,
          scope.language,
        ),
        monthlyInstrumentHistory: allSql<{
          month: string;
          investmentId: string;
          name: string;
          code: string | null;
          currency: string;
          count: number;
          knownAmounts: number;
          amountCents: number | null;
        }>(
          db,
          `SELECT substr(t.occurred_at,1,7) AS month, i.id AS investmentId,
          i.name, i.code, t.currency, count(*) AS count, count(t.amount_cents) AS knownAmounts,
          sum(t.amount_cents) AS amountCents
          FROM investment_transactions t JOIN investments i ON i.id=t.investment_id
          WHERE i.deleted_at IS NULL AND t.type='SELL'
            AND lower(trim(json_extract(t.raw_json,'$.description')))='rendimento'
            AND substr(t.occurred_at,1,10) BETWEEN ? AND ?
          GROUP BY month, i.id, t.currency ORDER BY month DESC, amountCents DESC LIMIT 501`,
          shiftLocalDateKeyMonths(scope.period.start, -23),
          scope.period.end,
        ).map((row) => ({
          ...row,
          href: `${base ? `${base}/` : ''}#/investment/${encodeURIComponent(row.investmentId)}`,
        })),
        historyBasis:
          'Calendar-month gross distributions by instrument for up to 24 months through report end, capped at 501 groups. A count of 501 means history may be truncated; do not infer absence. Compare like-for-like instrument and currency, not a fund distribution to total portfolio income. Missing records are not zero or proof of complete coverage.',
        bankDistributionHistory: allSql<{
          month: string;
          description: string;
          currency: string;
          status: string | null;
          count: number;
          amountCents: number;
          exampleId: string;
        }>(
          db,
          `SELECT substr(lof_investment_transfer_date(t.occurred_at),1,7) AS month,
          t.description, t.currency, t.status, count(*) AS count,
          sum(t.amount_cents) AS amountCents, min(t.id) AS exampleId
          FROM transactions t JOIN accounts a ON a.id=t.account_id
          WHERE t.deleted_at IS NULL AND a.type='BANK' AND t.amount_cents>0
            AND t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical=0)
            AND (t.payment_type='RENDIMENTO_APLIC_FINANCEIRA' OR upper(t.description) LIKE '%RENDIMENTO%')
            AND lof_investment_transfer_date(t.occurred_at) BETWEEN ? AND ?
          GROUP BY month, t.description, t.currency, t.status
          ORDER BY month DESC, amountCents DESC LIMIT 501`,
          shiftLocalDateKeyMonths(scope.period.start, -23),
          scope.period.end,
        ).map(({ exampleId, ...row }) => ({
          ...row,
          example: {
            id: exampleId,
            href: `${base ? `${base}/` : ''}#/transaction/${encodeURIComponent(exampleId)}`,
          },
        })),
        bankDistributionBasis:
          'Bank credits identified by provider yield payment type or description containing RENDIMENTO, grouped by exact description, month, currency and settlement status. Compare matching instruments across months, with bank history as fallback when investment history lacks a month. Do not add these to duplicate provider investment distributions. Example is one contributing transaction, not necessarily the whole aggregate. At 501 groups evidence may be truncated. Missing groups do not prove zero payouts.',
        bankRedemptionBasis:
          'Bank cash credits classified by provider as redemption, with provider settlement status. PENDING or unknown status is not proof of settled cash available to transfer, not additional investment proceeds to add to investment_activity. Includes automatic sweeps, not necessarily CDB disposals. Correlate account, date and description before grouping. At 101 rows evidence may be truncated. These cash credits can have different coverage from investment movement history.',
        transferBasis:
          'Linked bank transfer legs for funding investigation, not additional household income/spending to add to briefing totals. Internal_transfer groups are structurally excluded; investment_funding groups depend on existing taxonomy treatment and are not guaranteed excluded. Preserve the deterministic briefing totals rather than silently adjusting them. GroupId establishes linked legs, not the source of their funding. Compare redemption net settlement dates/amounts and account cash flows before describing a funding chain. Do not count both legs as separate outflows. At 101 rows evidence may be truncated. Dates use the report timezone.',
        summaryBasis:
          'Full-period gross totals, independent of pagination. Copy these totals rather than summing a page. Amounts with knownAmounts below count are incomplete. Distribution means provider SELL explicitly described Rendimento; fixed-income SELL is redemption, BUY is purchase. Other movements remain unclassified. Investment subtype is the provider classification and may label RDB as CDB. Instruments list all contributing codes/names. Gross amounts are not net proceeds, investment returns or household cash surplus.',
        units:
          'providerValue and providerNetAmount are original provider decimal strings in currency units. Gross and net can differ because of taxes. These movements can duplicate bank-side funding/redemption legs; never add them to household income or spending.',
        rows: rows.map((row) => ({
          ...row,
          href: `${base ? `${base}/` : ''}#/investment/${encodeURIComponent(row.investmentId)}`,
          amount:
            row.amountCents === null
              ? null
              : formatMoney(row.amountCents, scope.language, row.currency),
        })),
      };
    },
  }),
} as const;
