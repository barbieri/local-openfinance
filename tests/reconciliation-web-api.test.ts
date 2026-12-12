import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/load-config.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { recordTransactionAbsence } from '../src/openfinance/sync/transaction-observations.js';
import { BackgroundJobManager } from '../src/web/server/background-jobs.js';
import { createWebApp } from '../src/web/server/server.js';

async function fixture(databasePath = ':memory:') {
  const db = new DatabaseSync(databasePath);
  migrateDatabase(db);
  db.exec(`
    INSERT INTO connections(item_id, raw_json, synced_at) VALUES ('item', '{}', '2026-12-10');
    INSERT INTO accounts(id, connection_item_id, type, name, currency, raw_json, synced_at)
      VALUES ('account', 'item', 'BANK', 'Bank', 'BRL', '{}', '2026-12-10');
    INSERT INTO transactions(id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at)
      VALUES ('event', 'account', '2026-12-07T03:00:00Z', -15000, 'BRL', 'Stored description', '{}', '2026-12-10');
  `);
  const resolved = await loadConfig('examples/expenses-minimal-config.json');
  process.env['LOCAL_OPENFINANCE_WEB_TOKEN'] = 'reconciliation-test';
  const app = createWebApp({
    db,
    resolved: {
      ...resolved,
      config: {
        ...resolved.config,
        storage: { ...resolved.config.storage, databasePath },
      },
    },
    jobs: new BackgroundJobManager(),
  });
  return { db, app };
}

const headers = { Authorization: 'Bearer reconciliation-test', 'Content-Type': 'application/json' };

describe('reconciliation web API', () => {
  it('requires one authenticated token, remembers acknowledgement, and rejects outdated observation revisions', async () => {
    const { db, app } = await fixture();
    try {
      recordTransactionAbsence(
        db,
        'account',
        '2026-12-01',
        '2026-12-10',
        new Set(),
        '2026-12-10',
        false,
      );
      const post = (body: unknown) =>
        app.request('/api/transaction-reconciliation/dismiss', {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
      const unauthenticated = await app.request('/api/transaction-reconciliation/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transactionId: 'event', observationRevision: 1 }),
      });
      expect(unauthenticated.status).toBe(401);
      for (const body of [
        { transactionId: 'event' },
        { transactionId: 'event', observationRevision: '1' },
        { transactionId: 'event', observationRevision: 0 },
        { transactionId: 'event', observationRevision: 1, statusChangedAt: 'old' },
        { transactionId: 'event', observationRevision: 0, statusChangedAt: 'old' },
        { transactionId: 'event', observationRevision: 1, statusChangedAt: null },
      ])
        expect((await post(body)).status).toBe(400);
      expect((await post({ transactionId: 'event', observationRevision: 1 })).status).toBe(200);
      recordTransactionAbsence(
        db,
        'account',
        '2026-12-01',
        '2026-12-10',
        new Set(),
        '2026-12-11',
        false,
      );
      const unchanged = await app.request('/api/transaction-reconciliation', { headers });
      await expect(unchanged.json()).resolves.toEqual({ issues: [] });
      recordTransactionAbsence(
        db,
        'account',
        '2026-12-01',
        '2026-12-10',
        new Set(),
        '2026-12-12',
        true,
      );
      expect((await post({ transactionId: 'event', observationRevision: 1 })).status).toBe(409);
      expect((await post({ transactionId: 'event', observationRevision: 2 })).status).toBe(200);
      expect(
        db.prepare('SELECT count(*) AS n FROM transaction_upstream_observations').get()?.['n'],
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it('decodes existing raw PIX text on reads while preserving manual description notes and stored financial data', async () => {
    const { db, app } = await fixture();
    try {
      const description =
        'PIX EMITIDO OUTRA IF - Pix enviado|@Carlos Eduardo Silva|@***.123.456-**|@servico de manutencao de piscina Jardim E|@xemplo';
      db.prepare(
        'UPDATE transactions SET raw_json = ?, description = ?, merchant_name = ? WHERE id = ?',
      ).run(JSON.stringify({ description }), description, description, 'event');
      db.exec(`INSERT INTO entry_annotations(id, entry_type, entry_id, notes, source, created_at, updated_at)
        VALUES ('manual', 'transaction', 'event', 'My corrected description', 'manual', '2026-12-10', '2026-12-10')`);
      const before = db.prepare('SELECT * FROM transactions').all();
      const notes = db.prepare('SELECT * FROM entry_annotations').all();
      const result = await app.request('/api/transactions/event', { headers });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        transaction: {
          merchant_name: 'Carlos Eduardo Silva',
          description: 'servico de manutencao de piscina Jardim Exemplo',
          display_description: 'My corrected description',
        },
      });
      expect(db.prepare('SELECT * FROM transactions').all()).toEqual(before);
      expect(db.prepare('SELECT * FROM entry_annotations').all()).toEqual(notes);
    } finally {
      db.close();
    }
  });

  it('skips backups on rejected or idempotent reconciliation requests and writes one backup before real writes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'local-openfinance-reconcile-backup-'));
    const databasePath = path.join(dir, 'openfinance.sqlite');
    const { db, app } = await fixture(databasePath);
    const backups = () =>
      readdirSync(dir).filter(
        (name) =>
          name.includes('-before-notification-dismissal') ||
          name.includes('-before-duplicate-decision'),
      );
    try {
      db.exec(`
        INSERT INTO transactions(id, account_id, occurred_at, amount_cents, amount_in_account_currency_cents, currency, description, raw_json, synced_at)
          VALUES ('peer', 'account', '2026-12-07T03:01:00Z', -15000, -15000, 'BRL', 'Stored description', '{}', '2026-12-10');
        UPDATE transactions SET amount_in_account_currency_cents = -15000 WHERE id = 'event';
      `);
      recordTransactionAbsence(
        db,
        'account',
        '2026-12-01',
        '2026-12-10',
        new Set(['peer']),
        '2026-12-10',
        false,
      );
      expect(
        (
          await app.request('/api/transaction-reconciliation/dismiss', {
            method: 'POST',
            headers,
            body: JSON.stringify({ transactionId: 'event', observationRevision: 99 }),
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await app.request('/api/transaction-duplicates', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              transactionIds: ['event', 'missing'],
              decision: 'duplicate',
              survivorId: 'event',
            }),
          })
        ).status,
      ).toBe(400);
      expect(backups()).toEqual([]);

      expect(
        (
          await app.request('/api/transaction-reconciliation/dismiss', {
            method: 'POST',
            headers,
            body: JSON.stringify({ transactionId: 'event', observationRevision: 1 }),
          })
        ).status,
      ).toBe(200);
      expect(backups()).toHaveLength(1);
      expect(
        (
          await app.request('/api/transaction-reconciliation/dismiss', {
            method: 'POST',
            headers,
            body: JSON.stringify({ transactionId: 'event', observationRevision: 1 }),
          })
        ).status,
      ).toBe(200);
      expect(backups()).toHaveLength(1);

      expect(
        (
          await app.request('/api/transaction-duplicates', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              transactionIds: ['event', 'peer'],
              decision: 'duplicate',
              survivorId: 'event',
            }),
          })
        ).status,
      ).toBe(200);
      expect(backups()).toHaveLength(2);
      expect(
        (
          await app.request('/api/transaction-duplicates', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              transactionIds: ['event', 'peer'],
              decision: 'duplicate',
              survivorId: 'event',
            }),
          })
        ).status,
      ).toBe(200);
      expect(backups()).toHaveLength(2);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('lifecycle batch acknowledgement', () => {
  it('rejects mixed tokens and stale batches atomically and acknowledges only exact lifecycle versions', async () => {
    const { db, app } = await fixture();
    try {
      db.exec(`INSERT INTO transactions(id, account_id, occurred_at, amount_cents, currency, raw_json, synced_at)
        VALUES ('second', 'account', '2026-12-06', -100, 'BRL', '{}', '2026-12-10');
        INSERT INTO transaction_upstream_observations(transaction_id, last_checked_at, outcome, observation_revision, status_changed_at)
        VALUES ('event', '2026-12-10', 'uncertain', 3, 'v1'), ('second', '2026-12-10', 'missing', 4, 'v2');`);
      const before = db.prepare('SELECT * FROM transactions ORDER BY id').all();
      const post = (events: unknown) =>
        app.request('/api/transaction-reconciliation/dismiss-lifecycle', {
          method: 'POST',
          headers,
          body: JSON.stringify({ events }),
        });
      expect(
        (
          await app.request('/api/transaction-reconciliation/dismiss-lifecycle', {
            method: 'POST',
            body: JSON.stringify({ events: [{ transactionId: 'event', statusChangedAt: 'v1' }] }),
          })
        ).status,
      ).toBe(401);
      for (const events of [
        [],
        [{ transactionId: 'event', observationRevision: 3 }],
        [{ transactionId: 'event', statusChangedAt: 'v1', observationRevision: 3 }],
        [
          { transactionId: 'event', statusChangedAt: 'v1' },
          { transactionId: 'event', statusChangedAt: 'v1' },
        ],
      ]) {
        expect((await post(events)).status).toBe(400);
      }
      expect(
        (
          await post([
            { transactionId: 'event', statusChangedAt: 'v1' },
            { transactionId: 'second', statusChangedAt: 'old' },
          ])
        ).status,
      ).toBe(409);
      expect(
        db
          .prepare(
            'SELECT dismissed_status_changed_at FROM transaction_upstream_observations WHERE transaction_id = ?',
          )
          .get('event')?.['dismissed_status_changed_at'],
      ).toBeNull();
      expect(
        (
          await post([
            { transactionId: 'event', statusChangedAt: 'v1' },
            { transactionId: 'second', statusChangedAt: 'v2' },
          ])
        ).status,
      ).toBe(200);
      expect(
        db
          .prepare(
            'SELECT transaction_id, dismissed_status_changed_at, dismissed_observation_revision FROM transaction_upstream_observations ORDER BY transaction_id',
          )
          .all(),
      ).toEqual([
        {
          transaction_id: 'event',
          dismissed_status_changed_at: 'v1',
          dismissed_observation_revision: null,
        },
        {
          transaction_id: 'second',
          dismissed_status_changed_at: 'v2',
          dismissed_observation_revision: null,
        },
      ]);
      expect(db.prepare('SELECT * FROM transactions ORDER BY id').all()).toEqual(before);
      expect((await post([{ transactionId: 'event', statusChangedAt: 'v1' }])).status).toBe(409);
      db.exec(
        "UPDATE transaction_upstream_observations SET status_changed_at = 'v3' WHERE transaction_id = 'event'",
      );
      expect((await post([{ transactionId: 'event', statusChangedAt: 'v1' }])).status).toBe(409);
    } finally {
      db.close();
    }
  });
});
