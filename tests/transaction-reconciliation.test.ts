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
  it('uses saved annotations of either source but never assist proposals, and retains separate decisions', () => {
    const db = database();
    seed(db, 'pending', { description: 'Pagamento de boleto DDA PAG TIT' });
    seed(db, 'posted', {
      status: 'POSTED',
      description: 'Pagamento de boleto FIBERNET TELECOM LTDA',
    });
    db.prepare(`INSERT INTO annotation_assist_suggestions
      (entry_type, entry_id, status, proposal_json, computed_at, review_status)
      VALUES ('transaction', 'pending', 'ok', ?, '2026-12-12', 'pending')`).run(
      JSON.stringify({ notes: 'Internet FiberNet', categoryId: 'fibernet' }),
    );
    expect(listReconciliationIssues(db)).toEqual([]);
    for (const source of ['manual', 'suggested']) {
      db.prepare(`INSERT INTO entry_annotations
        (id, entry_type, entry_id, notes, source, created_at, updated_at)
        VALUES ('annotation', 'transaction', 'pending', 'Internet FiberNet', ?, '2026-12-12', '2026-12-12')
        ON CONFLICT(id) DO UPDATE SET source = excluded.source`).run(source);
      expect(listReconciliationIssues(db)).toMatchObject([
        {
          kind: 'possible_duplicate',
          evidence: 'accepted_note_identity',
          comparison: { acceptedNoteMatch: true, sharedProviderReference: false },
        },
      ]);
    }
    recordTransactionAbsence(
      db,
      'account',
      '2026-09-11',
      '2026-09-11',
      new Set(['posted']),
      '2026-12-12',
      false,
    );
    expect(listReconciliationIssues(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'upstream_uncertain',
          recommendation: 'review_ambiguous',
          candidates: [expect.objectContaining({ evidence: 'accepted_note_identity' })],
        }),
      ]),
    );
    db.prepare('UPDATE transactions SET raw_json = ? WHERE id = ?').run(
      JSON.stringify({ creditCardMetadata: { installmentNumber: 1, totalInstallments: 2 } }),
      'pending',
    );
    db.prepare('UPDATE transactions SET raw_json = ? WHERE id = ?').run(
      JSON.stringify({ creditCardMetadata: { installmentNumber: 2, totalInstallments: 2 } }),
      'posted',
    );
    expect(listReconciliationIssues(db)).toMatchObject([
      { kind: 'upstream_uncertain', candidates: [] },
    ]);
    db.exec("UPDATE transactions SET raw_json = '{}'");
    decideDuplicatePair(db, ['pending', 'posted'], null);
    expect(listReconciliationIssues(db)).toMatchObject([
      { kind: 'upstream_uncertain', candidates: [] },
    ]);
    db.close();
  });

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

describe('actionable upstream observations', () => {
  const metadata = (changes: Record<string, unknown> = {}) =>
    JSON.stringify({
      creditCardMetadata: {
        installmentNumber: 2,
        totalInstallments: 6,
        cardNumber: '1234',
        purchaseDate: '2026-05-12T14:32:00.000Z',
        ...changes,
      },
    });
  function observed(db: DatabaseSync, id: string) {
    const seen = new Set(
      db
        .prepare('SELECT id FROM transactions WHERE id <> ?')
        .all(id)
        .map((row) => String(row['id'])),
    );
    recordTransactionAbsence(
      db,
      'account',
      '2026-01-01',
      '2026-12-31',
      seen,
      '2026-12-12T12:00:00.000Z',
      false,
    );
  }
  it('exposes a review-only replacement 37 days away, context and no financial writes', () => {
    const db = database();
    seed(db, 'pending', { raw: metadata(), description: 'Purchase 02/06' });
    seed(db, 'posted', {
      raw: metadata(),
      date: '2026-10-18T03:00:00.000Z',
      status: 'POSTED',
      description: 'Purchase 02/06',
    });
    observed(db, 'pending');
    const before = db.prepare('SELECT * FROM transactions ORDER BY id').all();
    const issue = listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain');
    expect(issue).toMatchObject({
      recommendation: 'review_replacement',
      observation: { lastCheckedAt: '2026-12-12T12:00:00.000Z' },
      transaction: { account_name: 'Card', installment: { number: 2, total: 6, card: '1234' } },
      candidates: [
        {
          transaction: { id: 'posted' },
          evidence: 'matching_purchase_installment',
          comparison: { dateDifferenceDays: 37 },
        },
      ],
    });
    expect(db.prepare('SELECT * FROM transactions ORDER BY id').all()).toEqual(before);
    expect(db.prepare('SELECT * FROM transaction_duplicate_pairs').all()).toEqual([]);
    db.close();
  });
  it.each([
    { purchaseDate: '2026-05-13T14:32:00.000Z' },
    { purchaseDate: null },
    { purchaseDate: '1' },
    { purchaseDate: '2026-02-30T14:32:00.000Z' },
    { cardNumber: '5678' },
    { installmentNumber: 3 },
    { totalInstallments: 12 },
  ])(
    'keeps distant incomplete or conflicting installment evidence for monitoring: %j',
    (changes) => {
      const db = database();
      seed(db, 'pending', { raw: metadata() });
      seed(db, 'posted', {
        raw: metadata(changes),
        date: '2026-10-18T03:00:00.000Z',
        status: 'POSTED',
      });
      observed(db, 'pending');
      expect(
        listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain'),
      ).toMatchObject({ recommendation: 'monitor', candidates: [] });
      db.close();
    },
  );
  it.each(['1', '2026-02-30T14:32:00.000Z', 'not-a-date'])(
    'rejects identical malformed purchase timestamps: %s',
    (purchaseDate) => {
      const db = database();
      seed(db, 'pending', { raw: metadata({ purchaseDate }) });
      seed(db, 'posted', {
        raw: metadata({ purchaseDate }),
        date: '2026-10-18T03:00:00.000Z',
        status: 'POSTED',
      });
      observed(db, 'pending');
      expect(
        listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain'),
      ).toMatchObject({ recommendation: 'monitor', candidates: [] });
      db.close();
    },
  );
  it.each([
    { installmentNumber: '2junk' },
    { totalInstallments: 6.9 },
    { installmentNumber: 2.5 },
    { totalInstallments: '6e0' },
  ])('does not grant cross-date matching for malformed installment identity: %j', (changes) => {
    const db = database();
    seed(db, 'pending', { raw: metadata(changes), description: 'Purchase 02/06' });
    seed(db, 'posted', {
      raw: metadata(),
      date: '2026-10-18T03:00:00.000Z',
      status: 'POSTED',
      description: 'Purchase 02/06',
    });
    observed(db, 'pending');
    expect(listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain')).toMatchObject(
      { recommendation: 'monitor', candidates: [] },
    );
    db.close();
  });
  it('rejects conflicting purchase identity even without installment numbers on nearby identical descriptions', () => {
    const db = database();
    const noInstallment = { installmentNumber: null, totalInstallments: null };
    seed(db, 'pending', { description: 'TILE STORE', raw: metadata(noInstallment) });
    seed(db, 'posted', {
      description: 'TILE STORE',
      raw: metadata({ ...noInstallment, purchaseDate: '2026-05-13T14:32:00.000Z' }),
      status: 'POSTED',
    });
    observed(db, 'pending');
    expect(listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain')).toMatchObject(
      { recommendation: 'monitor', candidates: [] },
    );
    expect(listReconciliationIssues(db).filter((i) => i.kind === 'possible_duplicate')).toEqual([]);
    db.close();
  });
  it('bounds repeated-amount candidates without presenting a unique replacement', () => {
    const db = database();
    seed(db, 'pending', { raw: metadata() });
    for (let n = 0; n < 205; n++)
      seed(db, `posted-${n}`, {
        raw: metadata(),
        date: '2026-10-18T03:00:00.000Z',
        status: 'POSTED',
      });
    observed(db, 'pending');
    const issue = listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain');
    expect(issue).toMatchObject({
      recommendation: 'review_ambiguous',
      candidateSearchLimited: true,
    });
    expect(issue && 'candidates' in issue && issue.candidates).toHaveLength(5);
    db.close();
  });
  it('does not promote repeated descriptions at distant booking dates', () => {
    const db = database();
    for (const description of ['TOLL TAG', 'RENDIMENTO', 'TILE STORE']) {
      seed(db, description, { description });
      seed(db, `${description}-posted`, {
        description,
        date: '2026-10-18T03:00:00.000Z',
        status: 'POSTED',
      });
      observed(db, description);
    }
    expect(
      listReconciliationIssues(db)
        .filter((i) => i.kind === 'upstream_uncertain')
        .every((i) => 'candidates' in i && i.candidates.length === 0),
    ).toBe(true);
    db.close();
  });
  it('keeps multiple exact matches ambiguous and honors separate and manual exclusions', () => {
    const db = database();
    seed(db, 'pending', { raw: metadata() });
    for (const id of ['posted-a', 'posted-b'])
      seed(db, id, { raw: metadata(), date: '2026-10-18T03:00:00.000Z', status: 'POSTED' });
    observed(db, 'pending');
    expect(listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain')).toMatchObject(
      {
        recommendation: 'review_ambiguous',
        candidates: [{ transaction: { id: 'posted-a' } }, { transaction: { id: 'posted-b' } }],
      },
    );
    decideDuplicatePair(db, ['pending', 'posted-a'], null);
    db.prepare(
      "UPDATE transactions SET deleted_at = '2026-12-12', delete_reason = 'manual' WHERE id = 'posted-b'",
    ).run();
    expect(listReconciliationIssues(db).find((i) => i.kind === 'upstream_uncertain')).toMatchObject(
      { recommendation: 'monitor', candidates: [] },
    );
    db.close();
  });
});
