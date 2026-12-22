import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateDatabase } from '../src/db/migrate.js';
import type { OpenFinanceClient } from '../src/openfinance/client.js';
import { syncOpenFinanceData } from '../src/openfinance/sync/engine.js';

const databases: DatabaseSync[] = [];
const markerKey = 'investment_transactions:total_withdrawal:cdb';
const recentDate = new Date().toISOString();

function investment(id = 'cdb', status: string | null = 'ACTIVE', subtype = 'CDB') {
  return { id, type: 'FIXED_INCOME', subtype, status, name: id, balance: 100 };
}

function movement(id: string, amount = 1, date = recentDate) {
  return { id, amount, date, type: 'WITHDRAWAL', currencyCode: 'BRL' };
}

function fixture() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  migrateDatabase(db);
  const state = {
    investments: [investment()],
    pages: [[movement('known')]],
    failPage: 0,
    onPage: (_page: number) => {},
    response: null as Record<string, unknown> | null,
  };
  const post = vi.fn(async (route: string, body: Record<string, unknown>) => {
    switch (route) {
      case '/connections/list':
        return { connections: [{ item_id: 'connection' }] };
      case '/categories/list':
      case '/accounts/list':
      case '/loans/list':
        return { results: [] };
      case '/investments/list':
        return { results: state.investments, totalPages: 1 };
      case '/investments/transactions/list': {
        const page = Number(body['page']);
        state.onPage(page);
        if (page === state.failPage) {
          throw new Error('later page failed');
        }
        if (state.response) return state.response;
        return { results: state.pages[page - 1] ?? [], totalPages: state.pages.length };
      }
      default:
        throw new Error(`Unexpected route ${route}`);
    }
  });
  const sync = (forceUpsert = false, signal?: AbortSignal) =>
    syncOpenFinanceData(db, { post } as unknown as OpenFinanceClient, {
      connections: [],
      forceBeforeFetch: false,
      forceUpsert,
      lookbackDays: 7,
      pageSize: 2,
      ...(signal ? { signal } : {}),
    });
  const requests = () =>
    post.mock.calls
      .filter(([route]) => route === '/investments/transactions/list')
      .map(([, body]) => [body['investment_id'], body['page']]);
  const marker = () =>
    db.prepare('SELECT cursor_value FROM sync_cursors WHERE resource = ?').get(markerKey);
  const rows = () =>
    db.prepare('SELECT id, amount_cents FROM investment_transactions ORDER BY id').all();
  return { db, state, post, sync, requests, marker, rows };
}

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

describe('CDB total withdrawal sync', () => {
  it('fully refreshes final history on transition, then skips only its movements while metadata stays fresh', async () => {
    const f = fixture();
    await f.sync();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    f.state.pages = [
      [movement('known', 2), movement('final', 3, '2020-02-01')],
      [movement('old', 4, '2019-01-01')],
    ];
    f.post.mockClear();

    const terminal = await f.sync();

    expect(f.requests()).toEqual([
      ['cdb', 1],
      ['cdb', 2],
    ]);
    expect(terminal.investmentTransactions).toBe(3);
    expect(f.rows()).toEqual([
      { id: 'final', amount_cents: 300 },
      { id: 'known', amount_cents: 200 },
      { id: 'old', amount_cents: 400 },
    ]);
    expect(f.marker()).toEqual({ cursor_value: terminal.syncedAt });

    f.state.investments = [
      { ...investment('cdb', 'TOTAL_WITHDRAWAL'), name: 'fresh metadata', balance: 0 },
      investment('new-active'),
    ];
    f.state.pages = [[movement('new-active-row')]];
    f.post.mockClear();
    const repeated = await f.sync();

    expect(f.requests()).toEqual([['new-active', 1]]);
    expect(repeated.investmentTransactions).toBe(1);
    expect(
      f.db.prepare('SELECT name, balance_cents FROM investments WHERE id = ?').get('cdb'),
    ).toEqual({ name: 'fresh metadata', balance_cents: 0 });
    expect(f.rows()).toContainEqual({ id: 'old', amount_cents: 400 });
  });

  it.each([
    ['LCI', 'TOTAL_WITHDRAWAL'],
    ['CDB', null],
    ['CDB', 'ACTIVE'],
    ['CDB', 'PARTIAL_WITHDRAWAL'],
    ['CDB', 'MATURED'],
  ])('keeps syncing subtype %s with status %s', async (subtype, status) => {
    const f = fixture();
    f.state.investments = [investment('cdb', status, subtype)];
    await f.sync();
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([['cdb', 1]]);
    expect(f.marker()).toBeUndefined();
  });

  it('retries all pages and known IDs after a later-page failure without marking completion', async () => {
    const f = fixture();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    f.state.pages = [[movement('first', 1, '2020-01-01')], [movement('last', 2, '2019-01-01')]];
    f.state.failPage = 2;
    await expect(f.sync()).rejects.toThrow('later page failed');
    expect(f.marker()).toBeUndefined();
    expect(f.rows()).toEqual([{ id: 'first', amount_cents: 100 }]);

    f.state.failPage = 0;
    f.state.pages[0] = [movement('first', 7, '2020-01-01')];
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([
      ['cdb', 1],
      ['cdb', 2],
    ]);
    expect(f.rows()).toEqual([
      { id: 'first', amount_cents: 700 },
      { id: 'last', amount_cents: 200 },
    ]);
    expect(f.marker()).toBeDefined();
  });

  it.each([
    { totalPages: 2 },
    { results: null, totalPages: 1 },
    { results: [], totalPages: 2 },
    { results: [movement('partial')] },
    { results: [movement('partial')], totalPages: 0 },
    { results: [movement('partial')], totalPages: 1.5 },
  ])('retries terminal history after an incomplete response %j', async (response) => {
    const f = fixture();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    f.state.response = response;
    await expect(f.sync()).rejects.toThrow('Incomplete paginated response');
    expect(f.marker()).toBeUndefined();
    f.state.response = null;
    f.state.pages = [[movement('final', 6)]];
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([['cdb', 1]]);
    expect(f.rows()).toEqual([{ id: 'final', amount_cents: 600 }]);
    expect(f.marker()).toBeDefined();
  });

  it('marks an empty full scan complete', async () => {
    const f = fixture();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    f.state.pages = [[]];
    await f.sync();
    expect(f.marker()).toBeDefined();
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([]);
  });

  it('forces a completed terminal scan and invalidates completion if that refresh fails', async () => {
    const f = fixture();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    await f.sync();
    f.state.pages = [
      [movement('known', 8, '2020-01-01')],
      [movement('forced-old', 3, '2019-01-01')],
    ];
    f.post.mockClear();
    await f.sync(true);
    expect(f.requests()).toEqual([
      ['cdb', 1],
      ['cdb', 2],
    ]);
    expect(f.rows()).toContainEqual({ id: 'known', amount_cents: 800 });

    f.state.failPage = 2;
    await expect(f.sync(true)).rejects.toThrow('later page failed');
    expect(f.marker()).toBeUndefined();
    f.state.failPage = 0;
    f.state.pages[0] = [movement('known', 10, '2020-01-01')];
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([
      ['cdb', 1],
      ['cdb', 2],
    ]);
    expect(f.rows()).toContainEqual({ id: 'known', amount_cents: 1000 });
    expect(f.marker()).toBeDefined();
  });

  it.each([
    ['ACTIVE', 'CDB'],
    ['TOTAL_WITHDRAWAL', 'LCI'],
  ])(
    'invalidates completion on status %s subtype %s and fully scans re-finalization',
    async (status, subtype) => {
      const f = fixture();
      f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
      await f.sync();
      f.state.investments = [investment('cdb', status, subtype)];
      await f.sync();
      expect(f.marker()).toBeUndefined();
      f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
      f.state.pages = [
        [movement('known', 11, '2020-01-01')],
        [movement('re-final', 6, '2019-01-01')],
      ];
      f.post.mockClear();
      await f.sync();
      expect(f.requests()).toEqual([
        ['cdb', 1],
        ['cdb', 2],
      ]);
      expect(f.rows()).toContainEqual({ id: 'known', amount_cents: 1100 });
      expect(f.marker()).toBeDefined();
    },
  );

  it('does not mark completion when aborted during the final response', async () => {
    const f = fixture();
    const controller = new AbortController();
    f.state.investments = [investment('cdb', 'TOTAL_WITHDRAWAL')];
    f.state.onPage = () => controller.abort();
    await expect(f.sync(false, controller.signal)).rejects.toThrow();
    expect(f.marker()).toBeUndefined();
    f.state.onPage = () => {};
    f.post.mockClear();
    await f.sync();
    expect(f.requests()).toEqual([['cdb', 1]]);
    expect(f.marker()).toBeDefined();
  });
});
