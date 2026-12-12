import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrateDatabase } from '../src/db/migrate.js';
import { BackgroundJobManager } from '../src/web/server/background-jobs.js';
import { createWebApp } from '../src/web/server/server.js';

function seedTriageTransaction(db: DatabaseSync): void {
  db.prepare(
    `INSERT INTO connections (item_id, connector_id, connector_name, status, raw_json, synced_at)
     VALUES ('item-1', '601', 'Itaú', 'UPDATED', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO accounts (id, connection_item_id, type, name, currency, raw_json, synced_at)
     VALUES ('acct-1', 'item-1', 'BANK', 'Checking', 'BRL', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO transactions (
       id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
     ) VALUES ('tx-1', 'acct-1', '2026-06-01T12:00:00.000Z', -1000, 'BRL', 'Test', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO annotation_assist_suggestions (
       entry_type, entry_id, status, proposal_json, examples_json, confidence,
       used_classifier, computed_at, review_status
     ) VALUES (
       'transaction', 'tx-1', 'ok',
       '{"categoryOverrideId":null,"categoryId":null,"subCategoryId":null,"labelIds":[],"labelNames":[],"notes":null,"reasoning":null}',
       '[]', 0.9, 0, '2026-06-10T00:00:00.000Z', 'pending'
     )`,
  ).run();
}

describe('classify triage web API', () => {
  it('returns JSON for triage queue and stats', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);

    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: {
        config: { storage: { databasePath: ':memory:' }, annotation: {} },
      } as never,
      jobs: new BackgroundJobManager(),
    });

    const auth = { Authorization: 'Bearer test-token' };

    const statsRes = await app.request('/api/classify/triage/stats', { headers: auth });
    expect(statsRes.status).toBe(200);
    expect(statsRes.headers.get('content-type')).toContain('application/json');
    await expect(statsRes.json()).resolves.toEqual({ pending: 1 });

    const queueRes = await app.request('/api/classify/triage?limit=1&offset=0', { headers: auth });
    expect(queueRes.status).toBe(200);
    expect(queueRes.headers.get('content-type')).toContain('application/json');
    const queue = (await queueRes.json()) as { pending: number; items: { entryId: string }[] };
    expect(queue.pending).toBe(1);
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]?.entryId).toBe('tx-1');

    const detailRes = await app.request('/api/transactions/tx-1', { headers: auth });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { transaction: { id: string } };
    expect(detail.transaction.id).toBe('tx-1');
  });

  it('uses exactly the existing eligible classification scope in the unified queue and advances after explicit dismissal', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    try {
      db.exec(`INSERT INTO transactions(id, account_id, occurred_at, amount_cents, currency, raw_json, synced_at)
        VALUES ('deleted', 'acct-1', '2026-12-10', -300, 'BRL', '{}', '2026-12-10'),
          ('annotated', 'acct-1', '2026-12-09', -400, 'BRL', '{}', '2026-12-10');
        UPDATE transactions SET deleted_at = '2026-12-10' WHERE id = 'deleted';
        INSERT INTO entry_annotations(id, entry_type, entry_id, source, created_at, updated_at)
        VALUES ('note', 'transaction', 'annotated', 'manual', '2026-12-10', '2026-12-10');
        INSERT INTO annotation_assist_suggestions(entry_type, entry_id, status, proposal_json, examples_json, used_classifier, computed_at, review_status)
        SELECT 'transaction', id, 'ok', '{"categoryOverrideId":null,"categoryId":null,"subCategoryId":null,"labelIds":[],"notes":null}', '[]', 0, '2026-12-10', 'pending' FROM transactions WHERE id <> 'tx-1';`);
      process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
      const app = createWebApp({
        db,
        resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
        jobs: new BackgroundJobManager(),
      });
      const headers = { Authorization: 'Bearer test-token' };
      const queue = await app.request('/api/triage/queue', { headers });
      await expect(queue.json()).resolves.toMatchObject({
        items: [
          { id: 'classification:tx-1', kind: 'classification', suggestion: { entryId: 'tx-1' } },
        ],
      });
      const dismissed = await app.request('/api/classify/triage/tx-1/dismiss', {
        method: 'POST',
        headers,
      });
      expect(dismissed.status).toBe(200);
      await expect((await app.request('/api/triage/queue', { headers })).json()).resolves.toEqual({
        items: [],
      });
    } finally {
      db.close();
    }
  });

  it('soft deletes only explicit transaction ids and keeps a deleted detail permalink readable', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `INSERT INTO transactions (id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at)
       VALUES ('tx-2', 'acct-1', '2026-06-02T12:00:00.000Z', -2000, 'BRL', 'Second', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
      jobs: new BackgroundJobManager(),
    });
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

    const deleted = await app.request('/api/transactions/tx-1/delete', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        additionalTransactionIds: ['tx-2'],
        deleteReason: 'provider duplicate',
      }),
    });
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({
      requestedIds: ['tx-1', 'tx-2'],
      newlyDeletedIds: ['tx-1', 'tx-2'],
    });
    expect(
      db.prepare('SELECT deleted_at, delete_reason FROM transactions WHERE id = ?').get('tx-2'),
    ).toMatchObject({ delete_reason: 'provider duplicate' });

    const detail = await app.request('/api/transactions/tx-1', { headers });
    expect(detail.status).toBe(200);
    await expect(detail.json()).resolves.toMatchObject({
      transaction: { id: 'tx-1', delete_reason: 'provider duplicate' },
    });
    const queue = await app.request('/api/classify/triage?limit=1&offset=0', { headers });
    await expect(queue.json()).resolves.toEqual({ pending: 0, items: [] });

    const assist = await app.request('/api/classify/assist', {
      method: 'POST',
      headers,
      body: JSON.stringify({ entryType: 'transaction', entryId: 'tx-1' }),
    });
    expect(assist.status).toBe(404);

    const classification = await app.request('/api/transactions/tx-1/classification', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    expect(classification.status).toBe(404);
  });

  it('rejects an atomic delete when an explicit selected id is missing', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
      jobs: new BackgroundJobManager(),
    });
    const response = await app.request('/api/transactions/tx-1/delete', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ additionalTransactionIds: ['missing'] }),
    });
    expect(response.status).toBe(404);
    expect(db.prepare('SELECT deleted_at FROM transactions WHERE id = ?').get('tx-1')).toEqual({
      deleted_at: null,
    });
  });

  it('restores one deleted transaction without affecting related local data', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `INSERT INTO entry_annotations (id, entry_type, entry_id, source, created_at, updated_at)
       VALUES ('annotation-1', 'transaction', 'tx-1', 'manual', '2026-06-10T00:00:00.000Z', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `UPDATE transactions
       SET deleted_at = '2026-09-15T12:00:00.000Z', delete_reason = 'provider duplicate'
       WHERE id = 'tx-1'`,
    ).run();
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
      jobs: new BackgroundJobManager(),
    });
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

    const hiddenBeforeRestore = await app.request('/api/transactions', { headers });
    await expect(hiddenBeforeRestore.json()).resolves.toMatchObject({ rows: [] });

    const restored = await app.request('/api/transactions/tx-1/restore', {
      method: 'POST',
      headers,
    });
    expect(restored.status).toBe(200);
    await expect(restored.json()).resolves.toEqual({ transactionId: 'tx-1', restored: true });
    expect(
      db.prepare('SELECT deleted_at, delete_reason FROM transactions WHERE id = ?').get('tx-1'),
    ).toEqual({ deleted_at: null, delete_reason: null });
    expect(
      db.prepare('SELECT COUNT(*) AS count FROM entry_annotations WHERE entry_id = ?').get('tx-1'),
    ).toEqual({ count: 1 });
    const visibleAfterRestore = await app.request('/api/transactions', { headers });
    await expect(visibleAfterRestore.json()).resolves.toMatchObject({ rows: [{ id: 'tx-1' }] });

    const retried = await app.request('/api/transactions/tx-1/restore', {
      method: 'POST',
      headers,
    });
    await expect(retried.json()).resolves.toEqual({ transactionId: 'tx-1', restored: false });

    const missing = await app.request('/api/transactions/missing/restore', {
      method: 'POST',
      headers,
    });
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: 'Transaction not found' });
  });

  it('does not expose transfer suggestions with a deleted leg', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `INSERT INTO transactions (id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at)
       VALUES ('tx-2', 'acct-1', '2026-06-02T12:00:00.000Z', 1000, 'BRL', 'Other', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO transfer_link_suggestions (
         source_entry_id, destination_entry_id, kind, confidence, amount_confidence, time_confidence, created_at
       ) VALUES ('tx-1', 'tx-2', 'internal_transfer', 0.9, 1, 1, '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      "UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = 'tx-2'",
    ).run();
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
      jobs: new BackgroundJobManager(),
    });

    const response = await app.request('/api/transfers/suggestions/tx-1', {
      headers: { Authorization: 'Bearer test-token' },
    });
    await expect(response.json()).resolves.toEqual({ suggestion: null });
  });

  it('rejects every mutation endpoint after a transaction is deleted', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `INSERT INTO categories (id, name, name_translated, parent_id, raw_json, synced_at)
       VALUES ('cat-1', 'Category 1', 'Category 1', NULL, '{}', '2026-06-10T00:00:00.000Z'),
              ('cat-2', 'Category 2', 'Category 2', NULL, '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO transaction_category_overrides (transaction_id, category_id, updated_at)
       VALUES ('tx-1', 'cat-1', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO credit_card_bills (
         id, account_id, due_date, total_amount_cents, minimum_payment_cents,
         payment_status, currency, raw_json, synced_at
       ) VALUES (
         'bill-1', 'acct-1', '2026-06-15', 10000, 500,
         'OPEN', 'BRL', '{}', '2026-06-10T00:00:00.000Z'
       )`,
    ).run();
    db.prepare(
      "UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = 'tx-1'",
    ).run();
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
      jobs: new BackgroundJobManager(),
    });
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };

    const category = await app.request('/api/transactions/tx-1/category-override', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ categoryId: 'cat-2' }),
    });
    const clearCategory = await app.request('/api/transactions/tx-1/category-override', {
      method: 'DELETE',
      headers,
    });
    const billLink = await app.request('/api/transactions/tx-1/bill-link', {
      method: 'POST',
      headers,
      body: JSON.stringify({ billId: 'bill-1' }),
    });
    const triage = await app.request('/api/classify/triage/tx-1/apply', {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    });
    const annotation = await app.request('/api/classify', {
      method: 'POST',
      headers,
      body: JSON.stringify({ entryType: 'transaction', entryId: 'tx-1', notes: 'Deleted' }),
    });

    expect(category.status).toBe(404);
    expect(clearCategory.status).toBe(404);
    expect(billLink.status).toBe(404);
    expect(triage.status).toBe(404);
    expect(annotation.status).toBe(404);
    expect(
      db
        .prepare(
          `SELECT transaction_id, category_id
           FROM transaction_category_overrides WHERE transaction_id = 'tx-1'`,
        )
        .get(),
    ).toEqual({ transaction_id: 'tx-1', category_id: 'cat-1' });
    expect(db.prepare('SELECT * FROM credit_card_bill_transactions').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM entry_annotations').all()).toEqual([]);
    expect(
      db
        .prepare(
          `SELECT review_status FROM annotation_assist_suggestions
           WHERE entry_type = 'transaction' AND entry_id = 'tx-1'`,
        )
        .get(),
    ).toEqual({ review_status: 'pending' });
  });

  it('normalizes legacy proposals missing labelIds', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `UPDATE annotation_assist_suggestions SET proposal_json = '{"labelNames":["Old"]}' WHERE entry_id = 'tx-1'`,
    ).run();

    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: {
        config: { storage: { databasePath: ':memory:' }, annotation: {} },
      } as never,
      jobs: new BackgroundJobManager(),
    });

    const res = await app.request('/api/classify/triage?limit=1&offset=0', {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(res.status).toBe(200);
    const queue = (await res.json()) as {
      items: { proposal: { labelIds: string[]; labelNames: string[] } | null }[];
    };
    expect(queue.items[0]?.proposal).toEqual({
      categoryOverrideId: null,
      categoryId: null,
      subCategoryId: null,
      labelIds: [],
      labelNames: ['Old'],
      notes: null,
      reasoning: null,
    });
  });

  it('returns JSON error when proposal_json is malformed', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    db.prepare(
      `UPDATE annotation_assist_suggestions SET proposal_json = 'not-json' WHERE entry_id = 'tx-1'`,
    ).run();

    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const app = createWebApp({
      db,
      resolved: {
        config: { storage: { databasePath: ':memory:' }, annotation: {} },
      } as never,
      jobs: new BackgroundJobManager(),
    });

    const res = await app.request('/api/classify/triage?limit=1&offset=0', {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error: string };
    expect(body.error).toBeTruthy();
  });

  it('does not serve SPA HTML for unknown API routes', async () => {
    process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const app = createWebApp({
      db,
      resolved: {
        config: { storage: { databasePath: ':memory:' }, annotation: {} },
      } as never,
      jobs: new BackgroundJobManager(),
    });

    const res = await app.request('/api/this-route-does-not-exist', {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
    await expect(res.json()).resolves.toEqual({ error: 'Not found' });
  });
});

describe('read-only observation installment review', () => {
  it('adds opt-in enriched siblings in stable occurrence order without including deleted installments or changing data', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTriageTransaction(db);
    try {
      const add =
        db.prepare(`INSERT INTO transactions(id,account_id,occurred_at,amount_cents,currency,description,status,raw_json,synced_at,deleted_at)
        VALUES (?, 'acct-1', ?, -1000, 'BRL', ?, 'POSTED', ?, '2026-12-10', ?)`);
      for (const [id, number, time, deleted] of [
        ['anchor', 3, '2026-12-10T12:00:00Z', null],
        ['first', 1, '2026-10-10T12:00:00Z', null],
        ['second', 2, '2026-11-10T12:00:00Z', null],
        ['deleted', 4, '2027-01-10T12:00:00Z', '2026-12-10'],
      ] as const)
        add.run(
          id,
          time,
          `Appliance ${number}/6`,
          JSON.stringify({
            creditCardMetadata: {
              installmentNumber: number,
              totalInstallments: 6,
              cardNumber: '1234',
              purchaseDate: '2026-10-10T12:00:00Z',
            },
          }),
          deleted,
        );
      db.exec(
        `INSERT INTO entry_annotations(id,entry_type,entry_id,notes,source,created_at,updated_at) VALUES ('accepted','transaction','second','Accepted sibling note','manual','2026-12-10','2026-12-10');`,
      );
      process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'test-token';
      const app = createWebApp({
        db,
        resolved: { config: { storage: { databasePath: ':memory:' }, annotation: {} } } as never,
        jobs: new BackgroundJobManager(),
      });
      const headers = { Authorization: 'Bearer test-token' };
      const before = db.prepare('SELECT * FROM transactions ORDER BY id').all();
      const response = await app.request(
        '/api/transactions/anchor/installment-plan?include-siblings=true&locale=en-US',
        { headers },
      );
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        plan: { siblings: { id: string; annotation: { notes: string } | null }[] };
      };
      expect(result.plan.siblings.map((row) => row.id)).toEqual(['second', 'first']);
      expect(result.plan.siblings[0]?.annotation?.notes).toBe('Accepted sibling note');
      const standard = await app.request('/api/transactions/anchor/installment-plan', { headers });
      expect(
        ((await standard.json()) as { plan: Record<string, unknown> }).plan,
      ).not.toHaveProperty('siblings');
      expect(db.prepare('SELECT * FROM transactions ORDER BY id').all()).toEqual(before);
    } finally {
      db.close();
    }
  });
});
