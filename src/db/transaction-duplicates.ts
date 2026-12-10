import type { DatabaseSync } from 'node:sqlite';
import { resolveCanonicalAccountId } from './account-links.js';

export type DuplicateDecision = {
  first_id: string;
  second_id: string;
  decision: 'duplicate' | 'separate';
  survivor_id: string | null;
  owned_deleted_at: string | null;
  decided_at: string;
};

export function decideDuplicatePair(
  db: DatabaseSync,
  ids: readonly string[],
  survivorId: string | null,
  backup?: () => void,
): DuplicateDecision {
  if (ids.length !== 2 || ids[0] === ids[1] || ids.some((id) => !id.trim())) {
    throw new Error('Select exactly two distinct transactions');
  }
  const [first, second] = [...ids].sort() as [string, string];
  if (survivorId !== null && !ids.includes(survivorId))
    throw new Error('Choose a survivor from the pair');
  if (backup) {
    const unchanged = validateDuplicateDecision(db, ids, first, second, survivorId);
    if (unchanged) return unchanged;
    backup();
  }
  return writeDuplicateDecision(db, ids, first, second, survivorId);
}

function writeDuplicateDecision(
  db: DatabaseSync,
  ids: readonly string[],
  first: string,
  second: string,
  survivorId: string | null,
): DuplicateDecision {
  const transaction = db.isTransaction
    ? {
        begin: 'SAVEPOINT duplicate_pair',
        commit: 'RELEASE duplicate_pair',
        rollback: 'ROLLBACK TO duplicate_pair; RELEASE duplicate_pair',
      }
    : { begin: 'BEGIN IMMEDIATE', commit: 'COMMIT', rollback: 'ROLLBACK' };
  db.exec(transaction.begin);
  try {
    if (survivorId !== null) assertMatchingTransactions(db, ids);
    else assertExistingTransactions(db, ids);
    const previous = db
      .prepare('SELECT * FROM transaction_duplicate_pairs WHERE first_id = ? AND second_id = ?')
      .get(first, second) as DuplicateDecision | undefined;
    const decision = survivorId ? 'duplicate' : 'separate';
    if (previous?.decision === decision && previous.survivor_id === survivorId) {
      db.exec(transaction.commit);
      return previous;
    }
    restoreOwnedDeletion(db, previous);
    const stamp = new Date().toISOString();
    const ownedDeletedAt =
      survivorId === null ? null : suppressDuplicate(db, first, second, survivorId, stamp);
    db.prepare(`INSERT INTO transaction_duplicate_pairs
      (first_id, second_id, decision, survivor_id, owned_deleted_at, decided_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(first_id, second_id) DO UPDATE SET decision = excluded.decision,
        survivor_id = excluded.survivor_id, owned_deleted_at = excluded.owned_deleted_at,
        decided_at = excluded.decided_at`).run(
      first,
      second,
      decision,
      survivorId,
      ownedDeletedAt,
      stamp,
    );
    db.exec(transaction.commit);
    return {
      first_id: first,
      second_id: second,
      decision,
      survivor_id: survivorId,
      owned_deleted_at: ownedDeletedAt,
      decided_at: stamp,
    };
  } catch (error) {
    db.exec(transaction.rollback);
    throw error;
  }
}

function validateDuplicateDecision(
  db: DatabaseSync,
  ids: readonly string[],
  first: string,
  second: string,
  survivorId: string | null,
): DuplicateDecision | null {
  if (survivorId !== null) assertMatchingTransactions(db, ids);
  else assertExistingTransactions(db, ids);
  const previous = db
    .prepare('SELECT * FROM transaction_duplicate_pairs WHERE first_id = ? AND second_id = ?')
    .get(first, second) as DuplicateDecision | undefined;
  if (
    previous?.decision === (survivorId ? 'duplicate' : 'separate') &&
    previous.survivor_id === survivorId
  ) {
    return previous;
  }
  if (survivorId !== null) {
    assertSuppressibleDuplicate(db, first, second, survivorId, previous);
  }
  return null;
}

function assertExistingTransactions(db: DatabaseSync, ids: readonly string[]): void {
  const query = db.prepare('SELECT 1 FROM transactions WHERE id = ?');
  if (ids.some((id) => !query.get(id))) throw new Error('Transaction not found');
}

function assertSuppressibleDuplicate(
  db: DatabaseSync,
  first: string,
  second: string,
  survivorId: string,
  previous: DuplicateDecision | undefined,
): void {
  const survivor = db
    .prepare('SELECT deleted_at, delete_reason FROM transactions WHERE id = ?')
    .get(survivorId) as { deleted_at: string | null; delete_reason: string | null } | undefined;
  const restoredByPrevious =
    previous?.decision === 'duplicate' &&
    previous.owned_deleted_at !== null &&
    previous.survivor_id !== survivorId &&
    survivor?.deleted_at === previous.owned_deleted_at &&
    survivor.delete_reason === 'duplicate-pair';
  if (survivor?.deleted_at && !restoredByPrevious) {
    throw new Error('Restore the survivor before marking this pair');
  }
  const suppressedId = survivorId === first ? second : first;
  const conflict = db
    .prepare(`SELECT 1 FROM transaction_duplicate_pairs
        WHERE decision = 'duplicate' AND NOT (first_id = ? AND second_id = ?)
        AND ((survivor_id <> ? AND (first_id = ? OR second_id = ?)) OR first_id = ? OR second_id = ?)
        LIMIT 1`)
    .get(first, second, survivorId, survivorId, survivorId, suppressedId, suppressedId);
  if (conflict) {
    throw new Error('Resolve existing duplicate relationships before changing the survivor');
  }
}

export function transactionDuplicatePairs(db: DatabaseSync, id: string): DuplicateDecision[] {
  return db
    .prepare(`SELECT * FROM transaction_duplicate_pairs
    WHERE (first_id = ? OR second_id = ?) AND decision = 'duplicate'`)
    .all(id, id) as DuplicateDecision[];
}

function assertMatchingTransactions(db: DatabaseSync, ids: readonly string[]): void {
  const rows = ids.map((id) =>
    db
      .prepare(`
      SELECT id, account_id, amount_in_account_currency_cents, currency, deleted_at
      FROM transactions WHERE id = ?
    `)
      .get(id),
  );
  if (rows.some((row) => !row)) throw new Error('Transaction not found');
  const [a, b] = rows as [Record<string, unknown>, Record<string, unknown>];
  if (
    resolveCanonicalAccountId(db, String(a['account_id'])) !==
      resolveCanonicalAccountId(db, String(b['account_id'])) ||
    a['currency'] !== b['currency'] ||
    a['amount_in_account_currency_cents'] !== b['amount_in_account_currency_cents']
  ) {
    throw new Error(
      'Duplicate transactions must have the same account, currency and signed amount',
    );
  }
}

function restoreOwnedDeletion(db: DatabaseSync, previous: DuplicateDecision | undefined): void {
  if (previous?.decision === 'duplicate' && previous.owned_deleted_at) {
    const suppressedId =
      previous.survivor_id === previous.first_id ? previous.second_id : previous.first_id;
    db.prepare(`UPDATE transactions SET deleted_at = NULL, delete_reason = NULL
        WHERE id = ? AND deleted_at = ? AND delete_reason = 'duplicate-pair'`).run(
      suppressedId,
      previous.owned_deleted_at,
    );
  }
}

function suppressDuplicate(
  db: DatabaseSync,
  first: string,
  second: string,
  survivorId: string,
  stamp: string,
): string | null {
  const survivor = db.prepare('SELECT deleted_at FROM transactions WHERE id = ?').get(survivorId);
  if (survivor?.['deleted_at']) throw new Error('Restore the survivor before marking this pair');
  const suppressedId = survivorId === first ? second : first;
  const conflict = db
    .prepare(`SELECT 1 FROM transaction_duplicate_pairs
        WHERE decision = 'duplicate' AND NOT (first_id = ? AND second_id = ?)
        AND ((survivor_id <> ? AND (first_id = ? OR second_id = ?)) OR first_id = ? OR second_id = ?)
        LIMIT 1`)
    .get(first, second, survivorId, survivorId, survivorId, suppressedId, suppressedId);
  if (conflict)
    throw new Error('Resolve existing duplicate relationships before changing the survivor');
  const result = db
    .prepare(`UPDATE transactions SET deleted_at = ?, delete_reason = 'duplicate-pair'
        WHERE id = ? AND deleted_at IS NULL`)
    .run(stamp, suppressedId);
  return result.changes > 0 ? stamp : null;
}
