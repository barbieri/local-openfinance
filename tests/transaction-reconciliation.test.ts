import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { restoreTransaction } from '../src/db/entry-deletion.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { decideDuplicatePair } from '../src/db/transaction-duplicates.js';
import {
  createTransactionWebListFilters,
  listEnrichedTransactionsPage,
  listFilteredTransactionIds,
} from '../src/db/transaction-query.js';
import {
  dismissLifecycleNotification,
  dismissObservationNotification,
  listReconciliationIssues,
} from '../src/db/transaction-reconciliation.js';
import type { OpenFinanceClient } from '../src/openfinance/client.js';
import { syncTransactions } from '../src/openfinance/sync/engine.js';
import {
  recordTransactionAbsence,
  recordTransactionPresence,
  transactionRefreshFrom,
} from '../src/openfinance/sync/transaction-observations.js';

function database() {
  const db = new DatabaseSync(':memory:');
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
  options: {
    date?: string;
    status?: string;
    deleted?: boolean;
    raw?: string;
    description?: string;
  } = {},
) {
  db.prepare(`INSERT INTO transactions(id, account_id, occurred_at, amount_cents,
    amount_in_account_currency_cents, currency, description, status, raw_json, synced_at, deleted_at, delete_reason)
    VALUES (?, 'account', ?, -25000, -25000, 'BRL', ?, ?, ?, '2026-09-12', ?, ?)`).run(
    id,
    options.date ?? '2026-09-11T03:00:00.000Z',
    options.description ?? 'Payment',
    options.status ?? 'PENDING',
    options.raw ?? '{}',
    options.deleted ? '2026-09-20' : null,
    options.deleted ? 'manual' : null,
  );
}
const syncedAt = '2026-11-27T12:00:00.000Z';

describe('transaction lifecycle reconciliation', () => {
  it('refreshes a historical known pending ID, preserves deletion and cursor, and records missing only after complete non-degraded pagination', async () => {
    const db = database();
    seed(db, 'old', { deleted: true });
    seed(db, 'missing', { date: '2026-09-12T03:00:00.000Z' });
    db.exec(
      `INSERT INTO sync_cursors VALUES ('transactions:account:account', '2026-11-26T00:00:00.000Z', '2026-11-26');`,
    );
    const requests: Record<string, unknown>[] = [];
    const client = {
      post: async (_url: string, body: Record<string, unknown>) => {
        requests.push(body);
        return {
          results: [
            {
              id: 'old',
              date: '2026-09-11T03:00:00.000Z',
              status: 'POSTED',
              amount: -250,
              currencyCode: 'BRL',
            },
          ],
          total: 1,
          totalPages: 1,
        };
      },
    } as unknown as OpenFinanceClient;
    await syncTransactions(db, client, 'account', 7, 100, syncedAt);
    expect(requests[0]?.['from']).toBe('2026-09-11');
    expect(
      db
        .prepare('SELECT status, deleted_at, delete_reason FROM transactions WHERE id = ?')
        .get('old'),
    ).toEqual({ status: 'POSTED', deleted_at: '2026-09-20', delete_reason: 'manual' });
    expect(db.prepare('SELECT cursor_value FROM sync_cursors').get()?.['cursor_value']).toBe(
      '2026-11-26T00:00:00.000Z',
    );
    expect(
      db
        .prepare(
          'SELECT outcome, previous_status FROM transaction_upstream_observations WHERE transaction_id = ?',
        )
        .get('old'),
    ).toEqual({ outcome: 'present', previous_status: 'PENDING' });
    expect(
      db
        .prepare('SELECT outcome FROM transaction_upstream_observations WHERE transaction_id = ?')
        .get('missing')?.['outcome'],
    ).toBe('missing');
    db.close();
  });

  it('treats degraded and truncated responses as inconclusive, not deleted', async () => {
    for (const result of [
      { results: [], total: 0, totalPages: 1, provider_incident: { degraded: true } },
      { results: [], total: 2, totalPages: 2 },
      { results: [] },
    ]) {
      const db = database();
      seed(db, 'old');
      const client = { post: async () => result } as unknown as OpenFinanceClient;
      await syncTransactions(db, client, 'account', 7, 100, syncedAt);
      expect(
        db.prepare('SELECT outcome FROM transaction_upstream_observations').get()?.['outcome'],
      ).toBe('uncertain');
      expect(db.prepare('SELECT deleted_at FROM transactions').get()?.['deleted_at']).toBeNull();
      db.close();
    }
  });

  it('does not widen for future schedules and preserves future entries returned by the bank', async () => {
    const db = database();
    seed(db, 'future', { date: '2027-01-10T03:00:00.000Z' });
    expect(transactionRefreshFrom(db, 'account', '2026-11-20', syncedAt)).toBe('2026-11-20');
    db.exec(
      "INSERT INTO sync_cursors VALUES ('transactions:account:account', '2027-01-10T03:00:00.000Z', '2026-11-26')",
    );
    const client = {
      post: async () => ({
        results: [
          { id: 'future', date: '2027-01-10T03:00:00.000Z', status: 'PENDING', amount: -250 },
        ],
        total: 1,
        totalPages: 1,
      }),
    } as unknown as OpenFinanceClient;
    await syncTransactions(db, client, 'account', 7, 100, syncedAt);
    expect(
      db.prepare('SELECT outcome FROM transaction_upstream_observations').get()?.['outcome'],
    ).toBe('present');
    expect(db.prepare('SELECT cursor_value FROM sync_cursors').get()?.['cursor_value']).toBe(
      syncedAt,
    );
    db.close();
  });

  it('does not record absence after a failed page and retries historical pending rows on the next run', async () => {
    const db = database();
    seed(db, 'old');
    const client = {
      post: async () => {
        throw new Error('upstream failed');
      },
    } as unknown as OpenFinanceClient;
    await expect(syncTransactions(db, client, 'account', 7, 100, syncedAt)).rejects.toThrow(
      'upstream failed',
    );
    expect(
      db.prepare('SELECT count(*) AS n FROM transaction_upstream_observations').get()?.['n'],
    ).toBe(0);
    expect(transactionRefreshFrom(db, 'account', '2026-11-20', syncedAt)).toBe('2026-09-11');
    db.close();
  });
});

describe('duplicate decisions', () => {
  it('does not propose separate installments, but still proposes copies of the same installment', () => {
    const db = database();
    const metadata = (number: number) =>
      JSON.stringify({
        providerId: 'same',
        creditCardMetadata: {
          installmentNumber: number,
          totalInstallments: 2,
          cardNumber: '1234',
          billId: 'bill',
        },
      });
    seed(db, 'a', { status: 'POSTED', description: 'PHARMACY01/02', raw: metadata(1) });
    seed(db, 'b', { status: 'POSTED', description: 'PHARMACY02/02', raw: metadata(2) });
    seed(db, 'c', { status: 'POSTED', description: 'PHARMACY01/02', raw: metadata(1) });
    const pairs = listReconciliationIssues(db)
      .filter((issue) => issue.kind === 'possible_duplicate')
      .map((issue) => [issue.transaction.id, issue.related?.id]);
    expect(pairs).toEqual([['a', 'c']]);
    db.close();
  });
  it('stores pair correlation and excludes only the chosen loser, idempotently, with reversible ownership', () => {
    const db = database();
    seed(db, 'a');
    seed(db, 'b');
    const first = decideDuplicatePair(db, ['b', 'a'], 'a');
    expect(first).toMatchObject({ first_id: 'a', second_id: 'b', survivor_id: 'a' });
    expect(decideDuplicatePair(db, ['a', 'b'], 'a')).toEqual(first);
    expect(
      db
        .prepare('SELECT sum(amount_cents) AS amount FROM transactions WHERE deleted_at IS NULL')
        .get()?.['amount'],
    ).toBe(-25000);
    decideDuplicatePair(db, ['a', 'b'], null);
    expect(
      db
        .prepare('SELECT sum(amount_cents) AS amount FROM transactions WHERE deleted_at IS NULL')
        .get()?.['amount'],
    ).toBe(-50000);
    db.close();
  });

  it('preserves pre-existing manual deletions on undo and rejects chains', () => {
    const db = database();
    seed(db, 'a');
    seed(db, 'b', { deleted: true });
    seed(db, 'c');
    decideDuplicatePair(db, ['a', 'b'], 'a');
    decideDuplicatePair(db, ['a', 'b'], null);
    expect(
      db.prepare('SELECT delete_reason FROM transactions WHERE id = ?').get('b')?.['delete_reason'],
    ).toBe('manual');
    decideDuplicatePair(db, ['a', 'c'], 'a');
    expect(() => decideDuplicatePair(db, ['a', 'b'], 'b')).toThrow();
    expect(() => decideDuplicatePair(db, ['a'], 'a')).toThrow('exactly two');
    db.close();
  });

  it('ordinary restore clears the exclusion relationship and allows a fresh decision', () => {
    const db = database();
    seed(db, 'a');
    seed(db, 'b');
    decideDuplicatePair(db, ['a', 'b'], 'a');
    restoreTransaction(db, 'b');
    expect(db.prepare('SELECT decision FROM transaction_duplicate_pairs').get()?.['decision']).toBe(
      'separate',
    );
    decideDuplicatePair(db, ['a', 'b'], 'a');
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(1);
    db.close();
  });

  it('prevents competing survivors and allows undo after upstream fields change', () => {
    const db = database();
    seed(db, 'a');
    seed(db, 'b');
    seed(db, 'c');
    decideDuplicatePair(db, ['a', 'b'], 'a');
    expect(() => decideDuplicatePair(db, ['c', 'b'], 'c')).toThrow('existing duplicate');
    db.prepare(
      "UPDATE transactions SET amount_in_account_currency_cents = -90000 WHERE id = 'b'",
    ).run();
    expect(() => decideDuplicatePair(db, ['a', 'b'], null)).not.toThrow();
    expect(
      db.prepare("SELECT deleted_at FROM transactions WHERE id = 'b'").get()?.['deleted_at'],
    ).toBeNull();
    db.close();
  });

  it('proposes the remaining active pair after resolving a triple, but retains manual deletions', () => {
    const db = database();
    for (const id of ['a', 'b', 'c']) seed(db, id, { description: 'Event tickets' });
    seed(db, 'd', { description: 'Event tickets', deleted: true });
    decideDuplicatePair(db, ['b', 'c'], 'c');
    const pairs = listReconciliationIssues(db)
      .filter((issue) => issue.kind === 'possible_duplicate')
      .map((issue) => [issue.transaction.id, issue.related?.id]);
    expect(pairs).not.toContainEqual(['a', 'b']);
    expect(pairs.every((pair) => !pair.includes('b'))).toBe(true);
    expect(pairs).toContainEqual(['a', 'c']);
    expect(pairs).toContainEqual(['a', 'd']);
    db.close();
  });

  it('proposes shared provider references but never confirms similar real purchases and remembers separate decisions', () => {
    const db = database();
    seed(db, 'a', {
      raw: '{"providerId":"reference"}',
      status: 'POSTED',
      description: 'Pagamento recebido',
    });
    seed(db, 'b', {
      raw: '{"providerId":"reference"}',
      status: 'POSTED',
      description: 'Pagamento recebido',
    });
    seed(db, 'c', { status: 'POSTED', description: 'Event tickets' });
    seed(db, 'd', { status: 'POSTED', description: 'Event tickets' });
    const issues = listReconciliationIssues(db);
    expect(
      issues.find((issue) => issue.transaction.id === 'a' && issue.related?.id === 'b')?.evidence,
    ).toBe('shared_provider_reference');
    expect(
      db.prepare('SELECT count(*) n FROM transactions WHERE deleted_at IS NULL').get()?.['n'],
    ).toBe(4);
    decideDuplicatePair(db, ['c', 'd'], null);
    expect(
      listReconciliationIssues(db).some(
        (issue) => issue.transaction.id === 'c' && issue.related?.id === 'd',
      ),
    ).toBe(false);
    db.close();
  });
});

describe('duplicate filters and lifecycle dismissal', () => {
  it('filters confirmed roles consistently for rows, totals and scoped exports, without suggestions or distinct decisions', () => {
    const db = database();
    for (const id of ['kept', 'excluded', 'distinct-a', 'distinct-b', 'candidate', 'manual'])
      seed(db, id);
    decideDuplicatePair(db, ['kept', 'excluded'], 'kept');
    decideDuplicatePair(db, ['distinct-a', 'distinct-b'], null);
    db.exec(
      "UPDATE transactions SET deleted_at = '2026-11-01', delete_reason = 'manual' WHERE id = 'manual'",
    );
    for (const [duplicates, expected] of [
      ['any', ['candidate', 'distinct-a', 'distinct-b', 'kept']],
      ['all', ['excluded', 'kept']],
      ['kept', ['kept']],
      ['excluded', ['excluded']],
    ] as const) {
      const filters = createTransactionWebListFilters({ duplicates });
      const result = listEnrichedTransactionsPage(db, filters, {
        limit: 100,
        offset: 0,
        sort: { column: 'date', descending: false },
      });
      expect(result.rows.map((row) => row.id).sort()).toEqual(expected);
      expect(result.total).toBe(expected.length);
      expect(result.summary[0]?.total).toBe(expected.length);
      expect([...listFilteredTransactionIds(db, filters)].sort()).toEqual(expected);
    }
    const only = createTransactionWebListFilters({ duplicates: 'all', deletedVisibility: 'only' });
    expect(listFilteredTransactionIds(db, only)).toEqual(['excluded']);
    expect(
      listFilteredTransactionIds(
        db,
        createTransactionWebListFilters({ duplicates: 'kept', deletedVisibility: 'only' }),
      ),
    ).toEqual([]);
    db.close();
  });

  it('persists dismissal across unchanged syncs and rejects stale tokens without changing transactions or decisions', () => {
    const db = database();
    seed(db, 'event');
    recordTransactionPresence(db, 'event', 'POSTED', syncedAt, { status: 'PENDING' });
    const before = db.prepare('SELECT * FROM transactions').all();
    expect(
      listReconciliationIssues(db).find((issue) => issue.kind === 'stale')?.statusChangedAt,
    ).toBe(syncedAt);
    expect(dismissLifecycleNotification(db, 'event', syncedAt)).toBe(true);
    recordTransactionPresence(db, 'event', 'POSTED', '2026-11-28T12:00:00Z', { status: 'POSTED' });
    expect(listReconciliationIssues(db).filter((issue) => issue.kind === 'stale')).toEqual([]);
    const next = '2026-11-29T12:00:00Z';
    recordTransactionPresence(db, 'event', 'PENDING', next, { status: 'POSTED' });
    expect(dismissLifecycleNotification(db, 'event', syncedAt)).toBe(false);
    expect(
      listReconciliationIssues(db).find((issue) => issue.kind === 'stale')?.statusChangedAt,
    ).toBe(next);
    expect(db.prepare('SELECT * FROM transactions').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM transaction_duplicate_pairs').all()).toEqual([]);
    expect(dismissLifecycleNotification(db, 'event', next)).toBe(true);
    expect(dismissLifecycleNotification(db, 'event', next)).toBe(true);
    db.close();
  });
});

describe('observation acknowledgement', () => {
  it('persists across identical rechecks, resurfaces changed and renewed evidence, and leaves finances intact', () => {
    const db = database();
    seed(db, 'event');
    const before = db.prepare('SELECT * FROM transactions').all();
    const absent = (time: string, reliable = false) =>
      recordTransactionAbsence(
        db,
        'account',
        '2020-01-01',
        '2030-01-01',
        new Set(),
        time,
        reliable,
      );
    absent(syncedAt);
    const issue = listReconciliationIssues(db).find((issue) => issue.kind === 'upstream_uncertain');
    expect(issue?.observationRevision).toBe(1);
    expect(dismissObservationNotification(db, 'event', 1)).toBe(true);
    absent('2026-11-28');
    expect(listReconciliationIssues(db)).toEqual([]);
    absent('2026-11-29', true);
    expect(listReconciliationIssues(db)[0]?.kind).toBe('missing_upstream');
    expect(dismissObservationNotification(db, 'event', 1)).toBe(false);
    expect(dismissObservationNotification(db, 'event', 2)).toBe(true);
    recordTransactionPresence(db, 'event', 'POSTED', '2026-11-30', undefined);
    absent('2026-12-01', true);
    expect(listReconciliationIssues(db)[0]?.observationRevision).toBe(4);
    expect(db.prepare('SELECT * FROM transactions').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM transaction_upstream_observations').all()).toHaveLength(1);
    db.close();
  });

  it('hides observation warnings for confirmed excluded duplicates', () => {
    const db = database();
    seed(db, 'kept');
    seed(db, 'excluded');
    decideDuplicatePair(db, ['kept', 'excluded'], 'kept');
    recordTransactionAbsence(
      db,
      'account',
      '2020-01-01',
      '2030-01-01',
      new Set(['kept']),
      syncedAt,
      false,
    );
    expect(listReconciliationIssues(db)).toEqual([]);
    db.close();
  });
});
