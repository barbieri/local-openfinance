import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { migrateDatabase } from '../src/db/migrate.js';
import {
  dismissLifecycleNotifications,
  listReconciliationIssues,
} from '../src/db/transaction-reconciliation.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  migrateDatabase(db);
  db.exec(`INSERT INTO connections(item_id, raw_json, synced_at) VALUES ('i', '{}', '2026-12-10');
    INSERT INTO accounts(id, connection_item_id, type, name, currency, raw_json, synced_at) VALUES ('a', 'i', 'BANK', 'Bank', 'BRL', '{}', '2026-12-10');`);
  const events = Array.from({ length: 500 }, (_, i) => ({
    transactionId: `t${i}`,
    statusChangedAt: `v${i}`,
  }));
  const transaction = db.prepare(
    "INSERT INTO transactions(id, account_id, occurred_at, amount_cents, currency, raw_json, synced_at) VALUES (?, 'a', '2026-12-10', -100, 'BRL', '{}', '2026-12-10')",
  );
  const observation = db.prepare(
    "INSERT INTO transaction_upstream_observations(transaction_id, last_checked_at, outcome, status_changed_at) VALUES (?, '2026-12-10', 'present', ?)",
  );
  for (const event of events) {
    transaction.run(event.transactionId);
    observation.run(event.transactionId, event.statusChangedAt);
  }
  return { db, events };
}

describe('atomic lifecycle batch', () => {
  it('backs up once for 500 events and revalidates every token after the backup', () => {
    const { db, events } = fixture();
    try {
      db.exec(`UPDATE transaction_upstream_observations SET outcome = 'missing' WHERE transaction_id = 't0';
        INSERT INTO transactions(id,account_id,occurred_at,amount_cents,amount_in_account_currency_cents,currency,description,raw_json,synced_at) VALUES
          ('pair-a','a','2026-12-11T12:00:00Z',-99999,-99999,'BRL','Repeated private payment','{"providerId":"pair"}','2026-12-11'),
          ('pair-b','a','2026-12-11T12:01:00Z',-99999,-99999,'BRL','Repeated private payment','{"providerId":"pair"}','2026-12-11');`);
      const issues = listReconciliationIssues(db);
      expect(issues.filter((issue) => issue.kind === 'stale')).toHaveLength(500);
      expect(issues.filter((issue) => issue.kind === 'missing_upstream')).toHaveLength(1);
      expect(issues.filter((issue) => issue.kind === 'possible_duplicate')).toHaveLength(1);

      const race = vi.fn(() =>
        db.exec(
          "UPDATE transaction_upstream_observations SET status_changed_at = 'changed' WHERE transaction_id = 't499'",
        ),
      );
      expect(dismissLifecycleNotifications(db, events, race)).toBe(false);
      expect(race).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            'SELECT count(*) AS n FROM transaction_upstream_observations WHERE dismissed_status_changed_at IS NOT NULL',
          )
          .get()?.['n'],
      ).toBe(0);
      db.exec(
        "UPDATE transaction_upstream_observations SET status_changed_at = 'v499' WHERE transaction_id = 't499'",
      );
      const backup = vi.fn();
      expect(dismissLifecycleNotifications(db, events, backup)).toBe(true);
      expect(backup).toHaveBeenCalledTimes(1);
      expect(
        db
          .prepare(
            'SELECT count(*) AS n FROM transaction_upstream_observations WHERE dismissed_status_changed_at IS NOT NULL',
          )
          .get()?.['n'],
      ).toBe(500);
    } finally {
      db.close();
    }
  });
  it('never writes if backup fails and rolls back partial SQL failures', () => {
    const { db, events } = fixture();
    try {
      expect(() =>
        dismissLifecycleNotifications(db, events, () => {
          throw new Error('backup failed');
        }),
      ).toThrow('backup failed');
      db.exec(
        "CREATE TRIGGER fail_batch BEFORE UPDATE OF dismissed_status_changed_at ON transaction_upstream_observations WHEN NEW.transaction_id = 't1' BEGIN SELECT RAISE(ABORT, 'failure'); END;",
      );
      expect(() => dismissLifecycleNotifications(db, events, () => {})).toThrow('failure');
      expect(
        db
          .prepare(
            'SELECT count(*) AS n FROM transaction_upstream_observations WHERE dismissed_status_changed_at IS NOT NULL',
          )
          .get()?.['n'],
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
