import type { LocalDatePeriod } from './period.js';
import { previousPeriodFor } from './report-analysis.js';
import { formatRatio } from './report-analysis-helpers.js';
import type { ReportFact } from './report-analysis-types.js';
import { buildReportPeriodHref } from './report-candidates.js';
import type { ReportQueryScope } from './report-scope.js';

const MAX_DRIVERS = 8;

export function buildMonthlyReview(
  facts: readonly ReportFact[],
  scope: ReportQueryScope,
  publicBaseUrl: string | undefined,
  portfolioFacts: readonly ReportFact[] = [],
) {
  const previousPeriod = previousPeriodFor(scope.period, 'monthly');
  const inPeriod = (fact: ReportFact, period: LocalDatePeriod) =>
    fact.date >= period.start && fact.date <= period.end;
  const current = facts.filter((fact) => inPeriod(fact, scope.period));
  const previous = facts.filter((fact) => inPeriod(fact, previousPeriod));
  const currencies = [...new Set([...current, ...previous].map((fact) => fact.currency))].sort();
  return {
    period: scope.period,
    previousPeriod,
    accounting:
      'Reportable facts only. Expenses are gross; refunds are separate. Cash surplus is income + refunds - expenses. Categories and overlapping labels must not be added together. Absence of transactions does not prove complete bank coverage. An own-account investment transfer can leave connected coverage without being spending or loss. Missing destination-account records prevent full reconciliation; never fabricate the missing leg or position.',
    investmentValuation:
      'Investment tools and the allocation snapshot show current synced holdings, not period-end holdings. Snapshot changes are not investment returns. Do not attribute them to the report month without dated position and cash-flow evidence.',
    portfolioMovements: portfolioFacts
      .filter((fact) => inPeriod(fact, scope.period))
      .toSorted((a, b) => b.cents - a.cents)
      .slice(0, MAX_DRIVERS),
    portfolioMovementWarning:
      'Bank-side investment flows are separate from spending and income and may duplicate investment_activity legs. Own-account transfers remain excluded. Do not sum them into cash surplus or claim every flow is a contribution or return.',
    currencies: currencies.map((currency) => {
      const now = current.filter((fact) => fact.currency === currency);
      const prior = previous.filter((fact) => fact.currency === currency);
      const totals = (rows: readonly ReportFact[]) => {
        const sum = (direction: ReportFact['direction']) =>
          rows.reduce((total, fact) => total + (fact.direction === direction ? fact.cents : 0), 0);
        const expenseCents = sum('expense');
        const incomeCents = sum('income');
        const refundCents = sum('refund');
        return {
          transactions: rows.length,
          expenseCents,
          incomeCents,
          refundCents,
          cashSurplusCents: incomeCents + refundCents - expenseCents,
        };
      };
      const groups = (kind: 'category' | 'label' | 'income-source') => {
        const byId = new Map<
          string,
          { id: string; name: string; currentCents: number; previousCents: number }
        >();
        accumulateGroups(byId, now, 'currentCents', kind);
        accumulateGroups(byId, prior, 'previousCents', kind);
        const rows = [...byId.values()].sort(
          (a, b) =>
            Math.max(b.currentCents, b.previousCents) - Math.max(a.currentCents, a.previousCents),
        );
        return {
          totalGroups: rows.length,
          truncated: rows.length > MAX_DRIVERS,
          rows: rows.slice(0, MAX_DRIVERS).map((row) => ({
            ...row,
            deltaCents: row.currentCents - row.previousCents,
            deltaRatio:
              row.previousCents === 0
                ? null
                : (row.currentCents - row.previousCents) / row.previousCents,
            ...(kind === 'income-source'
              ? {}
              : {
                  href: buildReportPeriodHref({
                    publicBaseUrl,
                    period: scope.period,
                    kind,
                    id: row.id,
                    useCreditPurchaseDate: scope.useCreditPurchaseDate,
                  }),
                }),
          })),
        };
      };
      const currentTotals = totals(now);
      const previousTotals = totals(prior);
      const cashSurplusDeltaCents =
        currentTotals.cashSurplusCents - previousTotals.cashSurplusCents;
      return {
        currency,
        current: currentTotals,
        cashSurplusChange: {
          deltaCents: cashSurplusDeltaCents,
          ratio: formatRatio(
            previousTotals.cashSurplusCents > 0
              ? cashSurplusDeltaCents / previousTotals.cashSurplusCents
              : null,
            scope.language,
          ),
          basis:
            'Income + refunds - gross expenses. Percentage is unavailable for a nonpositive prior surplus.',
        },
        settlementStatus: {
          posted: totals(now.filter((fact) => fact.status === 'POSTED')),
          pending: totals(now.filter((fact) => fact.status === 'PENDING')),
          unknown: totals(
            now.filter((fact) => fact.status !== 'POSTED' && fact.status !== 'PENDING'),
          ),
          warning:
            'Totals include historical PENDING records. They are not necessarily settled, and POSTED-only can omit card history. Reconcile possible pending/posted duplicates before asserting a spending change.',
        },
        previous: previousTotals,
        spendingCategories: groups('category'),
        spendingLabels: groups('label'),
        incomeSources: groups('income-source'),
        incomeLabelHistory: buildIncomeLabelHistory(
          facts.filter((fact) => fact.currency === currency),
          scope.period,
        ),
        incomeSourceHistory: groups('income-source').rows.map((source) => {
          const history = facts.filter(
            (fact) =>
              fact.currency === currency && fact.direction === 'income' && fact.party === source.id,
          );
          return {
            source: source.name,
            reportableCoverageStart: facts[0]?.date ?? null,
            sourceFirstObserved: history[0]?.date ?? null,
            total: history.length,
            truncated: history.length > 48,
            selection:
              'Largest 48 events across loaded history, ordered by date. Use paginated history tools for omitted events.',
            events: history
              .toSorted((a, b) => b.cents - a.cents)
              .slice(0, 48)
              .sort((a, b) => a.date.localeCompare(b.date))
              .map((fact) => ({
                date: fact.date,
                cents: fact.cents,
                detail: fact.detail,
                classification: fact.classification,
                taxonomies: fact.taxonomies,
                href: fact.href,
              })),
          };
        }),
        largestTransactions: now.toSorted((a, b) => b.cents - a.cents).slice(0, MAX_DRIVERS),
        largestTransactionsTruncated: now.length > MAX_DRIVERS,
      };
    }),
  };
}

type ReviewGroup = { id: string; name: string; currentCents: number; previousCents: number };

function accumulateGroups(
  groups: Map<string, ReviewGroup>,
  facts: readonly ReportFact[],
  field: 'currentCents' | 'previousCents',
  kind: 'category' | 'label' | 'income-source',
): void {
  const direction = kind === 'income-source' ? 'income' : 'expense';
  for (const fact of facts) {
    if (fact.direction !== direction) continue;
    const keys =
      kind === 'income-source'
        ? [{ id: fact.party, path: fact.party }]
        : fact.taxonomies.filter((taxonomy) => taxonomy.kind === kind && taxonomy.depth === 1);
    for (const key of keys) {
      const group = groups.get(key.id) ?? {
        id: key.id,
        name: key.path,
        currentCents: 0,
        previousCents: 0,
      };
      group[field] += fact.cents;
      groups.set(key.id, group);
    }
  }
}

function buildIncomeLabelHistory(facts: readonly ReportFact[], period: LocalDatePeriod) {
  const confirmed = facts.filter(
    (fact) => fact.classification === 'confirmed' || fact.classification === 'accepted-suggestion',
  );
  const currentLabels = new Map<string, { name: string; cents: number }>();
  for (const fact of confirmed) {
    if (fact.direction !== 'income' || fact.date < period.start || fact.date > period.end) continue;
    for (const taxonomy of fact.taxonomies) {
      if (taxonomy.kind === 'label')
        currentLabels.set(taxonomy.id, {
          name: taxonomy.path,
          cents: (currentLabels.get(taxonomy.id)?.cents ?? 0) + fact.cents,
        });
    }
  }
  return [...currentLabels]
    .sort(([, a], [, b]) => b.cents - a.cents)
    .slice(0, MAX_DRIVERS)
    .map(([id, { name }]) => {
      const months = new Map<
        string,
        { cents: number; count: number; examples: readonly ReportFact[] }
      >();
      for (const fact of confirmed) {
        if (
          fact.direction !== 'income' ||
          !fact.taxonomies.some((taxonomy) => taxonomy.kind === 'label' && taxonomy.id === id)
        )
          continue;
        const month = fact.date.slice(0, 7);
        const value = months.get(month) ?? { cents: 0, count: 0, examples: [] };
        months.set(month, {
          cents: value.cents + fact.cents,
          count: value.count + 1,
          examples: [...value.examples, fact].sort((a, b) => b.cents - a.cents).slice(0, 3),
        });
      }
      return {
        id,
        name,
        totalCurrentLabels: currentLabels.size,
        labelsTruncated: currentLabels.size > MAX_DRIVERS,
        recentLargerEventCadence: largerEventCadence([...months]),
        basis:
          'Income grouped by user classification across counterparty display-name variants. Labels may overlap; do not add label totals.',
        months: [...months]
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-24)
          .map(([month, value]) => ({
            month,
            cents: value.cents,
            count: value.count,
            examples: value.examples.map((fact) => ({
              date: fact.date,
              cents: fact.cents,
              party: fact.party,
              href: fact.href,
            })),
          })),
      };
    });
}

function largerEventCadence(months: readonly [string, { readonly cents: number }][]) {
  const ordered = months.toSorted(([a], [b]) => a.localeCompare(b)).slice(-24);
  const amounts = ordered.map(([, value]) => value.cents).sort((a, b) => a - b);
  const upper = amounts[Math.floor(amounts.length / 2)];
  const lower = amounts[Math.floor((amounts.length - 1) / 2)];
  const median = upper === undefined || lower === undefined ? undefined : (upper + lower) / 2;
  if (median === undefined || median <= 0) return null;
  const larger = ordered.filter(([, value]) => value.cents >= median * 1.5).slice(-3);
  if (larger.length !== 3) return null;
  const indices = larger.map(
    ([month]) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)),
  );
  const gaps = indices.slice(1).map((value, index) => value - (indices[index] ?? value));
  if (!gaps.every((gap) => gap === 3)) return null;
  return {
    candidate: 'quarterly-topups',
    basis:
      'Latest three monthly totals at least 1.5 times the observed positive-month median, each spaced three months apart. This is an observed cadence candidate, not a future payment guarantee; inspect linked classifications and events.',
    medianCents: median,
    observations: larger.map(([month, value]) => ({ month, cents: value.cents })),
  };
}
