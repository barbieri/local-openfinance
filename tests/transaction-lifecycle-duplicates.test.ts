import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { migrateDatabase } from '../src/db/migrate.js';
import { decideDuplicatePair } from '../src/db/transaction-duplicates.js';
import {
  findExactLifecycleDuplicates,
  reconcileExactLifecycleDuplicates,
} from '../src/db/transaction-lifecycle-duplicates.js';

function database(file = ':memory:') {
  const db = new DatabaseSync(file);
  migrateDatabase(db);
  db.exec(`
    INSERT INTO connections(item_id, raw_json, synced_at) VALUES ('item', '{}', '2026-11-01');
    INSERT INTO accounts(id, connection_item_id, type, name, currency, raw_json, synced_at)
      VALUES ('account', 'item', 'CREDIT', 'Card', 'BRL', '{}', '2026-11-01');
  `);
  return db;
}
function seed(
  db: DatabaseSync,
  id: string,
  status: string,
  raw: Record<string, unknown> = {},
  date = '2026-05-07T03:00:00.000Z',
) {
  db.prepare(`INSERT INTO transactions(id, account_id, occurred_at, amount_cents,
    amount_in_account_currency_cents, currency, description, payment_type, status, raw_json, synced_at)
    VALUES (?, 'account', ?, -45, -45, 'BRL', 'Airline Web*EX123456789', 'CREDIT', ?, ?, '2026-11-01')`).run(
    id,
    date,
    status,
    JSON.stringify(raw),
  );
}

describe('exact lifecycle duplicate reconciliation', () => {
  it('never auto-excludes an installment with missing identity on the pending side', () => {
    const db = database();
    seed(db, 'a', 'PENDING');
    seed(db, 'b', 'POSTED', {
      creditCardMetadata: { installmentNumber: 1, totalInstallments: 2, cardNumber: '1234' },
    });
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(2);
    db.close();
  });
  it('keeps POSTED once, accepts sparse pending enrichment at local midnight, and preserves annotations and undo', () => {
    const db = database();
    seed(db, 'pending', 'PENDING', { amount: '-0.45', type: 'CREDIT', status: 'PENDING' });
    seed(db, 'posted', 'POSTED', {
      amount: -0.45,
      type: 'CREDIT',
      status: 'POSTED',
      providerId: 'settled',
      paymentData: null,
      creditCardMetadata: { cardNumber: '5678', billId: 'bill' },
    });
    const rawBefore = db.prepare('SELECT id, raw_json FROM transactions ORDER BY id').all();
    db.exec(`INSERT INTO entry_annotations(id, entry_type, entry_id, notes, source, created_at, updated_at)
      VALUES ('note', 'transaction', 'pending', 'Keep this note', 'manual', '2026-11-01', '2026-11-01')`);
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([
      { pendingId: 'pending', postedId: 'posted' },
    ]);
    expect(db.prepare('SELECT id FROM transactions WHERE deleted_at IS NULL').all()).toEqual([
      { id: 'posted' },
    ]);
    expect(
      db
        .prepare('SELECT sum(amount_cents) total FROM transactions WHERE deleted_at IS NULL')
        .get()?.['total'],
    ).toBe(-45);
    expect(db.prepare('SELECT id, raw_json FROM transactions ORDER BY id').all()).toEqual(
      rawBefore,
    );
    expect(db.prepare('SELECT notes FROM entry_annotations').get()?.['notes']).toBe(
      'Keep this note',
    );
    expect(
      db.prepare('SELECT decision, survivor_id FROM transaction_duplicate_pairs').get(),
    ).toEqual({
      decision: 'duplicate',
      survivor_id: 'posted',
    });
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    decideDuplicatePair(db, ['pending', 'posted'], null);
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(2);
    db.close();
  });

  it.each(['posted-only', 'nearby', 'invalid', 'blank', 'ambiguous'])(
    'does not automatically collapse %s',
    (scenario) => {
      const db = database();
      seed(
        db,
        'a',
        scenario === 'posted-only' ? 'POSTED' : 'PENDING',
        {},
        scenario === 'invalid' ? 'bad-date' : undefined,
      );
      seed(
        db,
        'b',
        'POSTED',
        {},
        scenario === 'nearby'
          ? '2026-05-07T03:00:01.000Z'
          : scenario === 'invalid'
            ? 'bad-date'
            : undefined,
      );
      if (scenario === 'blank') db.exec("UPDATE transactions SET description = ' '");
      if (scenario === 'ambiguous') seed(db, 'c', 'POSTED');
      expect(reconcileExactLifecycleDuplicates(db), scenario).toEqual([]);
      db.close();
    },
  );

  it('rejects conflicting nested parties, bill IDs, operation types and original amounts', () => {
    const conflicts = [
      [
        { paymentData: { payer: { document: '111' } } },
        { paymentData: { payer: { document: '222' } } },
      ],
      [{ creditCardMetadata: { billId: 'one' } }, { creditCardMetadata: { billId: 'two' } }],
      [{ operationType: 'PIX' }, { operationType: 'TED' }],
    ];
    for (const [left, right] of conflicts) {
      const db = database();
      seed(db, 'a', 'PENDING', left);
      seed(db, 'b', 'POSTED', right);
      expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
      db.close();
    }
    const db = database();
    seed(db, 'a', 'PENDING');
    seed(db, 'b', 'POSTED');
    db.exec("UPDATE transactions SET amount_cents = -46 WHERE id = 'a'");
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    db.close();
  });

  it.each(['separate', 'deleted', 'relationship', 'deleted-third'])('preserves %s', (scenario) => {
    const db = database();
    seed(db, 'a', 'PENDING');
    seed(db, 'b', 'POSTED');
    if (scenario === 'separate') decideDuplicatePair(db, ['a', 'b'], null);
    if (scenario === 'deleted')
      db.exec(
        "UPDATE transactions SET deleted_at = 'manual', delete_reason = 'manual' WHERE id = 'a'",
      );
    if (scenario === 'relationship' || scenario === 'deleted-third') {
      seed(db, 'c', 'POSTED');
      if (scenario === 'relationship') decideDuplicatePair(db, ['b', 'c'], 'b');
      else
        db.exec(
          "UPDATE transactions SET deleted_at = 'manual', delete_reason = 'manual' WHERE id = 'c'",
        );
    }
    const before = db
      .prepare('SELECT id, deleted_at, delete_reason FROM transactions ORDER BY id')
      .all();
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    expect(
      db.prepare('SELECT id, deleted_at, delete_reason FROM transactions ORDER BY id').all(),
    ).toEqual(before);
    db.close();
  });

  it('rechecks decisions after acquiring the write lock, preserving a concurrent separate choice', () => {
    const db = database();
    seed(db, 'a', 'PENDING');
    seed(db, 'b', 'POSTED');
    const execute = db.exec.bind(db);
    let intervened = false;
    vi.spyOn(db, 'exec').mockImplementation((sql) => {
      if (sql === 'BEGIN IMMEDIATE' && !intervened) {
        intervened = true;
        decideDuplicatePair(db, ['a', 'b'], null);
      }
      execute(sql);
    });
    expect(reconcileExactLifecycleDuplicates(db)).toEqual([]);
    expect(db.prepare('SELECT decision FROM transaction_duplicate_pairs').get()?.['decision']).toBe(
      'separate',
    );
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(2);
    db.close();
  });

  it('rolls back every exclusion if any member of the batch fails', () => {
    const db = database();
    seed(db, 'a', 'PENDING');
    seed(db, 'b', 'POSTED');
    seed(db, 'c', 'PENDING', {}, '2026-05-08T03:00:00.000Z');
    seed(db, 'd', 'POSTED', {}, '2026-05-08T03:00:00.000Z');
    db.exec(`CREATE TRIGGER reject_second_exclusion BEFORE UPDATE OF deleted_at ON transactions
      WHEN NEW.id = 'c' BEGIN SELECT RAISE(ABORT, 'test exclusion failure'); END`);
    expect(() => reconcileExactLifecycleDuplicates(db)).toThrow('test exclusion failure');
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(4);
    expect(db.prepare('SELECT count(*) n FROM transaction_duplicate_pairs').get()?.['n']).toBe(0);
    expect(db.isTransaction).toBe(false);
    db.close();
  });

  it('creates a consistent restorable backup before exclusion on a file database', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lifecycle-duplicates-'));
    const db = database(path.join(dir, 'db.sqlite'));
    try {
      db.exec('PRAGMA journal_mode = WAL');
      seed(db, 'a', 'PENDING');
      seed(db, 'b', 'POSTED');
      expect(findExactLifecycleDuplicates(db)).toEqual([{ pendingId: 'a', postedId: 'b' }]);
      reconcileExactLifecycleDuplicates(db);
      const backup = readdirSync(dir).find((name) =>
        name.includes('before-exact-lifecycle-duplicates'),
      );
      expect(backup).toBeDefined();
      const saved = new DatabaseSync(path.join(dir, backup ?? ''), { readOnly: true });
      expect(
        saved.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
      ).toBe(2);
      expect(saved.prepare('SELECT count(*) n FROM transaction_duplicate_pairs').get()?.['n']).toBe(
        0,
      );
      expect(saved.prepare('PRAGMA quick_check').get()?.['quick_check']).toBe('ok');
      saved.close();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
