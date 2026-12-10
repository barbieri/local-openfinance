import type { DatabaseSync } from 'node:sqlite';

export function transactionRefreshFrom(
  db: DatabaseSync,
  accountId: string,
  normalFrom: string,
  syncedAt: string,
): string {
  const row = db
    .prepare(`
    SELECT min(substr(t.occurred_at, 1, 10)) AS oldest
    FROM transactions t
    LEFT JOIN transaction_upstream_observations o ON o.transaction_id = t.id
    WHERE t.account_id = ? AND t.status = 'PENDING'
      AND t.occurred_at <= ?
      AND (o.last_checked_at IS NULL OR julianday(?) - julianday(o.last_checked_at) >= 7)
  `)
    .get(accountId, syncedAt, syncedAt) as { oldest: string | null };
  return row.oldest && row.oldest < normalFrom ? row.oldest : normalFrom;
}

export function recordTransactionPresence(
  db: DatabaseSync,
  id: string,
  status: string | null,
  syncedAt: string,
  previous: { status: string | null } | undefined,
): void {
  const changed = previous !== undefined && previous.status !== status;
  db.prepare(`
    INSERT INTO transaction_upstream_observations
      (transaction_id, last_seen_at, last_checked_at, outcome, previous_status, status_changed_at)
    VALUES (?, ?, ?, 'present', ?, ?)
    ON CONFLICT(transaction_id) DO UPDATE SET
      last_seen_at = excluded.last_seen_at,
      last_checked_at = excluded.last_checked_at,
      observation_revision = observation_revision + (outcome <> 'present'),
      outcome = 'present',
      previous_status = CASE WHEN ? THEN excluded.previous_status ELSE previous_status END,
      status_changed_at = CASE WHEN ? THEN excluded.status_changed_at ELSE status_changed_at END
  `).run(
    id,
    syncedAt,
    syncedAt,
    changed ? previous.status : null,
    changed ? syncedAt : null,
    Number(changed),
    Number(changed),
  );
}

export function recordTransactionAbsence(
  db: DatabaseSync,
  accountId: string,
  from: string,
  to: string,
  seen: ReadonlySet<string>,
  syncedAt: string,
  reliable: boolean,
): void {
  const rows = db
    .prepare(`
    SELECT id FROM transactions WHERE account_id = ?
      AND substr(occurred_at, 1, 10) >= ? AND substr(occurred_at, 1, 10) <= ?
  `)
    .all(accountId, from, to) as { id: string }[];
  const upsert = db.prepare(`
    INSERT INTO transaction_upstream_observations(transaction_id, last_checked_at, outcome)
    VALUES (?, ?, ?)
    ON CONFLICT(transaction_id) DO UPDATE SET
      last_checked_at = excluded.last_checked_at,
      observation_revision = observation_revision + (outcome <> excluded.outcome),
      outcome = excluded.outcome
  `);
  for (const row of rows) {
    if (!seen.has(row.id)) upsert.run(row.id, syncedAt, reliable ? 'missing' : 'uncertain');
  }
}
