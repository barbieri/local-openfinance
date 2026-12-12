import type { DatabaseSync } from 'node:sqlite';
import { duplicateInstallmentIdentity } from './transaction-duplicate-installments.js';
import {
  compareDuplicateTransactions,
  type DuplicateComparison,
  parseDuplicateRaw,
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
  account_name: string;
  installment: ReturnType<typeof duplicateInstallmentIdentity>;
};
type ReconciliationRow = Omit<ReconciliationTransaction, 'installment'> & {
  amount_cents: number;
  raw_json: string;
  accepted_notes: string | null;
};
export type ObservationCandidate = {
  transaction: ReconciliationTransaction;
  comparison: DuplicateComparison;
  evidence: string;
};
type ObservationIssue = {
  observation: { lastSeenAt: string | null; lastCheckedAt: string | null };
  recommendation: 'monitor' | 'review_replacement' | 'review_ambiguous';
  candidates: ObservationCandidate[];
  candidateSearchLimited: boolean;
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
  if (comparison.accountConflict || comparison.installmentConflict) return null;
  if (comparison.sharedProviderReference) return 'shared_provider_reference';
  if (comparison.counterpartyConflict) return null;
  if (comparison.acceptedNoteMatch) return 'accepted_note_identity';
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
    SELECT t.*, ea.notes AS accepted_notes, a.currency AS account_currency, a.type AS account_type, coalesce(al.name, a.name) AS account_name, o.last_seen_at, o.last_checked_at, o.outcome, o.previous_status, o.status_changed_at, o.dismissed_status_changed_at, o.observation_revision, o.dismissed_observation_revision
    FROM transaction_upstream_observations o JOIN transactions t ON t.id = o.transaction_id JOIN accounts a ON a.id = t.account_id LEFT JOIN account_labels al ON al.account_id = a.id LEFT JOIN entry_annotations ea ON ea.entry_type = 'transaction' AND ea.entry_id = t.id
    WHERE t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical = 0)
    AND NOT ${confirmedDuplicateSql('excluded')}
    AND o.outcome <> 'present' AND o.observation_revision IS NOT o.dismissed_observation_revision
    ORDER BY o.last_checked_at DESC, t.id LIMIT 200
  `)
    .all() as (ReconciliationRow & Record<string, unknown>)[];
  for (const row of observed) {
    if (
      row['outcome'] !== 'present' &&
      row['observation_revision'] !== row['dismissed_observation_revision']
    ) {
      const { candidates, candidateSearchLimited } = observationCandidates(db, row);
      issues.push({
        observation: {
          lastSeenAt: row['last_seen_at'] as string | null,
          lastCheckedAt: row['last_checked_at'] as string | null,
        },
        candidates,
        candidateSearchLimited,
        recommendation: observationRecommendation(candidates, candidateSearchLimited),
        kind: row['outcome'] === 'missing' ? 'missing_upstream' : 'upstream_uncertain',
        observationRevision: Number(row['observation_revision']),
        transaction: presentTransaction(row),
        related: null,
        evidence: String(row['outcome']),
      });
    }
  }
  return issues;
}

function listLifecycleIssues(db: DatabaseSync): ReconciliationIssue[] {
  const rows = db
    .prepare(`
    SELECT t.*, a.currency AS account_currency, a.type AS account_type,
      coalesce(al.name, a.name) AS account_name, o.previous_status, o.status_changed_at
    FROM transaction_upstream_observations o
    JOIN transactions t ON t.id = o.transaction_id
    JOIN accounts a ON a.id = t.account_id
    LEFT JOIN account_labels al ON al.account_id = a.id
    WHERE t.account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical = 0)
      AND NOT ${confirmedDuplicateSql('excluded')}
      AND o.status_changed_at IS NOT NULL AND o.status_changed_at IS NOT o.dismissed_status_changed_at
    ORDER BY t.occurred_at DESC, t.id LIMIT 1000
  `)
    .all() as (ReconciliationRow & { previous_status: string | null; status_changed_at: string })[];
  return rows.map((row) => ({
    kind: 'stale',
    statusChangedAt: row.status_changed_at,
    transaction: presentTransaction(row),
    related: null,
    evidence: `${row.previous_status ?? '?'} → ${row.status ?? '?'}`,
  }));
}

function observationRecommendation(
  candidates: ObservationCandidate[],
  searchLimited: boolean,
): ObservationIssue['recommendation'] {
  if (searchLimited) return 'review_ambiguous';
  if (candidates.length === 0) return 'monitor';
  return candidates.length === 1 && candidates[0]?.evidence === 'matching_purchase_installment'
    ? 'review_replacement'
    : 'review_ambiguous';
}

function observationCandidates(
  db: DatabaseSync,
  row: ReconciliationRow,
): Pick<ObservationIssue, 'candidates' | 'candidateSearchLimited'> {
  if (row.deleted_at) return { candidates: [], candidateSearchLimited: false };
  const candidates = db
    .prepare(`
    SELECT t.*, ea.notes AS accepted_notes, a.currency AS account_currency, a.type AS account_type,
      coalesce(al.name, a.name) AS account_name
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    LEFT JOIN account_labels al ON al.account_id = a.id LEFT JOIN entry_annotations ea ON ea.entry_type = 'transaction' AND ea.entry_id = t.id
    WHERE t.id <> ? AND t.account_id = ? AND t.currency = ?
      AND t.amount_cents = ? AND t.amount_in_account_currency_cents = ?
      AND t.deleted_at IS NULL
      AND (abs(julianday(t.occurred_at) - julianday(?)) <= 3
        OR (t.status <> ? AND t.status IN ('PENDING', 'POSTED') AND ? IN ('PENDING', 'POSTED')
          AND json_valid(t.raw_json) AND json_valid(?)
          AND json_extract(t.raw_json, '$.creditCardMetadata.cardNumber') = json_extract(?, '$.creditCardMetadata.cardNumber')
          AND json_extract(t.raw_json, '$.creditCardMetadata.purchaseDate') = json_extract(?, '$.creditCardMetadata.purchaseDate')))
      AND NOT ${confirmedDuplicateSql('excluded')}
      AND NOT EXISTS (SELECT 1 FROM transaction_duplicate_pairs p
        WHERE (p.first_id = ? AND p.second_id = t.id)
          OR (p.second_id = ? AND p.first_id = t.id))
    ORDER BY t.occurred_at DESC, t.id LIMIT 201
  `)
    .all(
      row.id,
      row.account_id,
      row.currency,
      row.amount_cents,
      row.amount_in_account_currency_cents,
      row.occurred_at,
      row.status,
      row.status,
      row.raw_json,
      row.raw_json,
      row.raw_json,
      row.id,
      row.id,
    ) as unknown as ReconciliationRow[];
  const result: ObservationCandidate[] = [];
  for (const candidate of candidates.slice(0, 200)) {
    const comparison = compareDuplicateTransactions(row, candidate);
    if (comparison.installmentConflict || comparison.counterpartyConflict) continue;
    const exactReplacement = comparison.lifecycle && comparison.matchingPurchaseInstallment;
    const evidence = exactReplacement
      ? 'matching_purchase_installment'
      : comparison.timeDifferenceSeconds <= 3 * 86400
        ? matchingEvidence(comparison)
        : null;
    if (evidence) result.push({ transaction: presentTransaction(candidate), comparison, evidence });
  }
  return {
    candidates: result.sort((a, b) => b.comparison.likeness - a.comparison.likeness).slice(0, 5),
    candidateSearchLimited: candidates.length > 200 || result.length > 5,
  };
}

export function listReconciliationIssues(db: DatabaseSync): ReconciliationIssue[] {
  const issues = [...listLifecycleIssues(db), ...listObservationIssues(db)];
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
    `SELECT t.*, ea.notes AS accepted_notes, a.currency AS account_currency, a.type AS account_type, coalesce(al.name, a.name) AS account_name FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN account_labels al ON al.account_id = a.id LEFT JOIN entry_annotations ea ON ea.entry_type = 'transaction' AND ea.entry_id = t.id WHERE t.id = ?`,
  );
  let duplicateCount = 0;
  for (const pair of pairs) {
    const a = load.get(pair['a_id'] ?? '') as ReconciliationTransaction & Record<string, unknown>;
    const b = load.get(pair['b_id'] ?? '') as ReconciliationTransaction & Record<string, unknown>;
    const comparison = compareDuplicateTransactions(
      a as typeof a & { raw_json: string },
      b as typeof b & { raw_json: string },
    );
    const evidence = matchingEvidence(comparison);
    if (evidence) {
      duplicateCount += 1;
      issues.push({
        kind: 'possible_duplicate',
        transaction: presentTransaction(a),
        related: presentTransaction(b),
        evidence,
        comparison,
      });
    }
    if (duplicateCount >= 200) break;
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

export function dismissLifecycleNotifications(
  db: DatabaseSync,
  events: readonly { readonly transactionId: string; readonly statusChangedAt: string }[],
  backup: () => void,
): boolean {
  const current = db.prepare(`SELECT 1 FROM transaction_upstream_observations
    WHERE transaction_id = ? AND status_changed_at = ?
      AND status_changed_at IS NOT dismissed_status_changed_at`);
  if (!events.every((event) => current.get(event.transactionId, event.statusChangedAt)))
    return false;
  backup();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!events.every((event) => current.get(event.transactionId, event.statusChangedAt))) {
      db.exec('ROLLBACK');
      return false;
    }
    for (const event of events)
      dismissLifecycleNotification(db, event.transactionId, event.statusChangedAt);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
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

function presentTransaction(
  row: Omit<ReconciliationTransaction, 'installment'> & { raw_json?: string },
): ReconciliationTransaction {
  return {
    account_name: row.account_name,
    installment: duplicateInstallmentIdentity(
      parseDuplicateRaw(row.raw_json ?? '{}'),
      row.description,
    ),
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
