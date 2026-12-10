import type { DatabaseSync } from 'node:sqlite';
import {
  compareDuplicateTransactions,
  type DuplicateComparison,
} from './transaction-duplicate-likeness.js';
import { confirmedDuplicateSql } from './transaction-duplicate-sql.js';
import { transactionDuplicatePairs } from './transaction-duplicates.js';

export type ReconciliationTransaction = {
  id: string;
  account_id: string;
  occurred_at: string;
  description: string | null;
  amount_in_account_currency_cents: number;
  currency: string;
  account_currency: string;
  account_type: string;
  status: string | null;
  deleted_at: string | null;
};
type ObservationIssue = {
  kind: 'missing_upstream' | 'upstream_uncertain';
  observationRevision: number;
  statusChangedAt?: never;
  related: null;
  comparison?: never;
};
type LifecycleIssue = {
  kind: 'stale';
  statusChangedAt: string;
  observationRevision?: never;
  related: null;
  comparison?: never;
};
type DuplicateIssue = {
  kind: 'possible_duplicate';
  related: ReconciliationTransaction;
  comparison: DuplicateComparison;
  statusChangedAt?: never;
  observationRevision?: never;
};
export type ReconciliationIssue = (ObservationIssue | LifecycleIssue | DuplicateIssue) & {
  transaction: ReconciliationTransaction;
  evidence: string;
};

function matchingEvidence(comparison: DuplicateComparison): string | null {
  if (comparison.installmentConflict) return null;
  if (comparison.sharedProviderReference) return 'shared_provider_reference';
  if (comparison.counterpartyConflict) return null;
  if (comparison.counterpartyMatch && comparison.descriptionLikeness >= 0.4)
    return 'shared_counterparty';
  if (comparison.descriptionLikeness >= 0.8)
    return comparison.lifecycle ? 'similar_description_lifecycle' : 'similar_description';
  return comparison.cardPayment ? 'card_payment_same_amount_nearby_date' : null;
}

function listObservationIssues(db: DatabaseSync): ReconciliationIssue[] {
  const issues: ReconciliationIssue[] = [];
  const observed = db
    .prepare(`
    SELECT t.*, a.currency AS account_currency, a.type AS account_type, o.outcome, o.previous_status, o.status_changed_at, o.dismissed_status_changed_at, o.observation_revision, o.dismissed_observation_revision
    FROM transaction_upstream_observations o JOIN transactions t ON t.id = o.transaction_id JOIN accounts a ON a.id = t.account_id
    WHERE t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical = 0)
    AND NOT ${confirmedDuplicateSql('excluded')}
    AND ((o.outcome <> 'present' AND o.observation_revision IS NOT o.dismissed_observation_revision) OR (o.status_changed_at IS NOT NULL AND o.status_changed_at IS NOT o.dismissed_status_changed_at))
    ORDER BY o.last_checked_at DESC LIMIT 100
  `)
    .all() as (ReconciliationTransaction & Record<string, unknown>)[];
  for (const row of observed) {
    if (row['status_changed_at'] && row['status_changed_at'] !== row['dismissed_status_changed_at'])
      issues.push({
        kind: 'stale',
        statusChangedAt: String(row['status_changed_at']),
        transaction: presentTransaction(row),
        related: null,
        evidence: `${String(row['previous_status'])} → ${row.status ?? '?'}`,
      });
    if (
      row['outcome'] !== 'present' &&
      row['observation_revision'] !== row['dismissed_observation_revision']
    )
      issues.push({
        kind: row['outcome'] === 'missing' ? 'missing_upstream' : 'upstream_uncertain',
        observationRevision: Number(row['observation_revision']),
        transaction: presentTransaction(row),
        related: null,
        evidence: String(row['outcome']),
      });
  }
  return issues;
}

export function listReconciliationIssues(db: DatabaseSync): ReconciliationIssue[] {
  const issues = listObservationIssues(db);
  const pairs = db
    .prepare(`
    SELECT a.id AS a_id, b.id AS b_id FROM transactions a
    JOIN transactions b ON a.account_id = b.account_id AND a.id < b.id
      AND a.amount_in_account_currency_cents = b.amount_in_account_currency_cents
      AND a.currency = b.currency
      AND b.occurred_at >= datetime(a.occurred_at, '-4 days')
      AND b.occurred_at <= datetime(a.occurred_at, '+4 days')
      AND abs(julianday(a.occurred_at) - julianday(b.occurred_at)) <= 3
    WHERE (a.deleted_at IS NULL OR b.deleted_at IS NULL)
      AND a.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical = 0)
      AND NOT EXISTS (SELECT 1 FROM transaction_duplicate_pairs p WHERE p.first_id = a.id AND p.second_id = b.id)
      AND NOT ${confirmedDuplicateSql('excluded', 'a')}
      AND NOT ${confirmedDuplicateSql('excluded', 'b')}
    ORDER BY a.occurred_at DESC LIMIT 2000
  `)
    .all();
  const load = db.prepare(
    'SELECT t.*, a.currency AS account_currency, a.type AS account_type FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE t.id = ?',
  );
  for (const pair of pairs) {
    const a = load.get(pair['a_id'] ?? '') as ReconciliationTransaction & Record<string, unknown>;
    const b = load.get(pair['b_id'] ?? '') as ReconciliationTransaction & Record<string, unknown>;
    const comparison = compareDuplicateTransactions(
      a as typeof a & { raw_json: string },
      b as typeof b & { raw_json: string },
    );
    const evidence = matchingEvidence(comparison);
    if (evidence)
      issues.push({
        kind: 'possible_duplicate',
        transaction: presentTransaction(a),
        related: presentTransaction(b),
        evidence,
        comparison,
      });
    if (issues.length >= 200) break;
  }
  return issues.sort((a, b) => (b.comparison?.likeness ?? -1) - (a.comparison?.likeness ?? -1));
}

export function dismissLifecycleNotification(
  db: DatabaseSync,
  transactionId: string,
  statusChangedAt: string,
  backup?: () => void,
): boolean {
  const existing = db
    .prepare(
      `SELECT dismissed_status_changed_at FROM transaction_upstream_observations
    WHERE transaction_id = ? AND status_changed_at = ?`,
    )
    .get(transactionId, statusChangedAt) as
    | { dismissed_status_changed_at: string | null }
    | undefined;
  if (!existing) return false;
  if (existing.dismissed_status_changed_at === statusChangedAt) return true;
  backup?.();
  const result = db
    .prepare(`UPDATE transaction_upstream_observations
    SET dismissed_status_changed_at = status_changed_at
    WHERE transaction_id = ? AND status_changed_at = ?`)
    .run(transactionId, statusChangedAt);
  return result.changes > 0;
}

export function dismissObservationNotification(
  db: DatabaseSync,
  transactionId: string,
  revision: number,
  backup?: () => void,
): boolean {
  const existing = db
    .prepare(
      `SELECT dismissed_observation_revision FROM transaction_upstream_observations
    WHERE transaction_id = ? AND observation_revision = ? AND outcome <> 'present'`,
    )
    .get(transactionId, revision) as { dismissed_observation_revision: number | null } | undefined;
  if (!existing) return false;
  if (existing.dismissed_observation_revision === revision) return true;
  backup?.();
  return (
    db
      .prepare(`UPDATE transaction_upstream_observations
    SET dismissed_observation_revision = observation_revision
    WHERE transaction_id = ? AND observation_revision = ? AND outcome <> 'present'`)
      .run(transactionId, revision).changes > 0
  );
}

export function getTransactionReconciliation(db: DatabaseSync, id: string) {
  return {
    observation:
      db
        .prepare('SELECT * FROM transaction_upstream_observations WHERE transaction_id = ?')
        .get(id) ?? null,
    pairs: transactionDuplicatePairs(db, id),
  };
}

function presentTransaction(row: ReconciliationTransaction): ReconciliationTransaction {
  return {
    id: row.id,
    account_id: row.account_id,
    occurred_at: row.occurred_at,
    description: row.description,
    amount_in_account_currency_cents: row.amount_in_account_currency_cents,
    currency: row.currency,
    account_currency: row.account_currency,
    account_type: row.account_type,
    status: row.status,
    deleted_at: row.deleted_at,
  };
}
