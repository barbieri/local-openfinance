import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { migrateDatabase } from '../src/db/migrate.js';
import { lookupTransferGroup } from '../src/state/entry-attributes.js';
import {
  confirmTransferPairs,
  detectTransferGroups,
  documentRank,
  type TransferPairProposal,
} from '../src/transfers/detect.js';

function seedTransferPair(db: DatabaseSync): { readonly outId: string; readonly inId: string } {
  db.prepare(
    `INSERT INTO connections (item_id, connector_id, connector_name, status, raw_json, synced_at)
     VALUES ('item-1', '601', 'Itau', 'UPDATED', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO accounts (id, connection_item_id, type, name, currency, raw_json, synced_at)
     VALUES ('acct-checking', 'item-1', 'BANK', 'Checking', 'BRL', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO accounts (id, connection_item_id, type, name, currency, raw_json, synced_at)
     VALUES ('acct-savings', 'item-1', 'BANK', 'Savings', 'BRL', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run();

  const outId = 'tx-out';
  const inId = 'tx-in';
  db.prepare(
    `INSERT INTO transactions (
      id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
    ) VALUES (?, 'acct-checking', '2026-06-10T10:00:00.000Z', -100000, 'BRL', 'Transfer out', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run(outId);
  db.prepare(
    `INSERT INTO transactions (
      id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
    ) VALUES (?, 'acct-savings', '2026-06-10T10:30:00.000Z', 100000, 'BRL', 'Transfer in', '{}', '2026-06-10T00:00:00.000Z')`,
  ).run(inId);

  return { outId, inId };
}

function transferProposal(
  sourceId: string,
  destinationId: string,
  amountCents: number,
): TransferPairProposal {
  return {
    source: {
      id: sourceId,
      accountId: 'acct-checking',
      accountType: 'BANK',
      occurredAt: '2026-06-10T10:00:00.000Z',
      amountCents: -amountCents,
      merchantName: null,
      description: 'Transfer out',
    },
    destination: {
      id: destinationId,
      accountId: 'acct-savings',
      accountType: 'BANK',
      occurredAt: '2026-06-10T10:30:00.000Z',
      amountCents,
      merchantName: null,
      description: 'Transfer in',
    },
    kind: 'internal_transfer',
    confidence: 1,
    amountConfidence: 1,
    timeConfidence: 1,
  };
}

describe('transfer detection', () => {
  it('applies transfer migration and links opposite transactions', async () => {
    const db = new DatabaseSync(':memory:');
    expect(migrateDatabase(db)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26,
      27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40,
    ]);

    const { outId, inId } = seedTransferPair(db);
    const summary = await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: false,
    });

    expect(summary.groupsCreated).toBe(1);
    expect(summary.membersLinked).toBe(2);
    expect(summary.proposed).toBe(1);
    expect(summary.skipped).toBe(0);

    const outGroup = lookupTransferGroup(db, 'transaction', outId);
    expect(outGroup?.kind).toBe('internal_transfer');
    expect(outGroup?.relatedEntryIds).toContain(inId);

    const { listEnrichedTransactions } = await import('../src/db/transaction-details.js');
    const enriched = listEnrichedTransactions(
      db,
      {
        status: 'all',
        accountIds: 'all',
        categoryIds: 'all',
        merchantPattern: null,
        paymentTypes: 'all',
        startDate: null,
        endDate: null,
      },
      'UTC',
    );
    const outRow = enriched.find((row) => row.id === outId);
    expect(outRow?.transfer_group?.related?.transaction_id).toBe(inId);
    expect(outRow?.transfer_group?.related?.description).toBe('Transfer in');
    expect(outRow?.transfer_group?.related?.amount_difference_cents).toBe(0);
  });

  it('ignores credit card transactions when detecting transfers', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const { outId } = seedTransferPair(db);

    db.prepare(
      `INSERT INTO accounts (id, connection_item_id, type, name, currency, raw_json, synced_at)
       VALUES ('acct-card', 'item-1', 'CREDIT', 'Card', 'BRL', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO transactions (
        id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
      ) VALUES ('tx-card', 'acct-card', '2026-06-10T10:15:00.000Z', 100000, 'BRL', 'Card in', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();

    const summary = await detectTransferGroups(db, {
      windowHours: 24,
      feeToleranceCents: 0,
      dryRun: false,
    });

    expect(summary.groupsCreated).toBe(1);
    expect(lookupTransferGroup(db, 'transaction', outId)?.relatedEntryIds).not.toContain('tx-card');
  });

  it('skips a manual pair when either selected transaction is deleted', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const { outId, inId } = seedTransferPair(db);
    db.prepare("UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = ?").run(
      inId,
    );

    const summary = await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: false,
      manualPair: { sourceId: outId, destinationId: inId },
    });

    expect(summary).toMatchObject({ groupsCreated: 0, membersLinked: 0, skipped: 1 });
  });

  it('rejects a stale confirmed pair when either transaction was deleted', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const { outId, inId } = seedTransferPair(db);
    let stalePair: Parameters<typeof detectTransferGroups>[1]['singlePair'];
    await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: true,
      onProposal: (proposal) => {
        stalePair = proposal;
      },
    });
    db.prepare("UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = ?").run(
      inId,
    );

    await expect(
      detectTransferGroups(db, {
        windowHours: 1,
        feeToleranceCents: 0,
        dryRun: false,
        singlePair: stalePair,
      }),
    ).rejects.toThrow('Transaction not found');
    expect(lookupTransferGroup(db, 'transaction', outId)).toBeUndefined();
  });

  it('rejects an entire confirmation batch before linking any pair', () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const { outId, inId } = seedTransferPair(db);
    db.prepare(
      `INSERT INTO transactions (
        id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
      ) VALUES
        ('tx-out-2', 'acct-checking', '2026-06-11T10:00:00.000Z', -50000, 'BRL', 'Transfer out 2', '{}', '2026-06-11T00:00:00.000Z'),
        ('tx-in-2', 'acct-savings', '2026-06-11T10:30:00.000Z', 50000, 'BRL', 'Transfer in 2', '{}', '2026-06-11T00:00:00.000Z')`,
    ).run();
    db.prepare(
      "UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = 'tx-in-2'",
    ).run();

    expect(() =>
      confirmTransferPairs(db, [
        transferProposal(outId, inId, 100_000),
        transferProposal('tx-out-2', 'tx-in-2', 50_000),
      ]),
    ).toThrow('Transaction not found');
    expect(db.prepare('SELECT * FROM transfer_groups').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM transfer_group_members').all()).toEqual([]);
  });

  it('does not enrich a live transfer with a deleted related leg', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    const { outId, inId } = seedTransferPair(db);
    await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: false,
    });
    db.prepare("UPDATE transactions SET deleted_at = '2026-09-15T12:00:00.000Z' WHERE id = ?").run(
      inId,
    );

    const { listEnrichedTransactions } = await import('../src/db/transaction-details.js');
    const live = listEnrichedTransactions(
      db,
      {
        status: 'all',
        accountIds: 'all',
        categoryIds: 'all',
        merchantPattern: null,
        paymentTypes: 'all',
        startDate: null,
        endDate: null,
      },
      'UTC',
    ).find((row) => row.id === outId);

    expect(live?.transfer_group?.related).toBeNull();
  });

  it('skips pairs rejected by confirmPair and tries the next candidate', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTransferPair(db);

    db.prepare(
      `INSERT INTO accounts (id, connection_item_id, type, name, currency, raw_json, synced_at)
       VALUES ('acct-other', 'item-1', 'BANK', 'Other', 'BRL', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO transactions (
        id, account_id, occurred_at, amount_cents, currency, description, raw_json, synced_at
      ) VALUES ('tx-other', 'acct-other', '2026-06-10T10:15:00.000Z', 100000, 'BRL', 'Other in', '{}', '2026-06-10T00:00:00.000Z')`,
    ).run();

    let promptCount = 0;
    const summary = await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: false,
      confirmPair: async () => {
        promptCount += 1;
        return promptCount > 1;
      },
    });

    expect(summary.proposed).toBe(2);
    expect(summary.skipped).toBe(1);
    expect(summary.groupsCreated).toBe(1);
  });
});

describe('anchored transfer suggestions', () => {
  it('keeps all anchor alternatives and excludes other currencies', async () => {
    const db = new DatabaseSync(':memory:');
    migrateDatabase(db);
    seedTransferPair(db);
    db.prepare(
      "INSERT INTO transactions (id, account_id, occurred_at, amount_cents, currency, raw_json, synced_at) VALUES ('alternate', 'acct-savings', '2026-06-10T10:20:00Z', 100000, 'BRL', '{}', '2026-06-10')",
    ).run();
    const proposals: TransferPairProposal[] = [];
    await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: true,
      anchorTransactionId: 'tx-out',
      onProposal: (pair) => proposals.push(pair),
    });
    expect(proposals.map((pair) => pair.destination.id).sort()).toEqual(['alternate', 'tx-in']);
    db.prepare("UPDATE transactions SET currency = 'USD' WHERE id = 'alternate'").run();
    proposals.length = 0;
    await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: true,
      anchorTransactionId: 'tx-out',
      onProposal: (pair) => proposals.push(pair),
    });
    expect(proposals.map((pair) => pair.destination.id)).toEqual(['tx-in']);
    db.close();
  });
});

describe('ambiguous transfer regression', () => {
  function seedAlternatives(db: DatabaseSync) {
    migrateDatabase(db);
    seedTransferPair(db);
    db.exec(`INSERT INTO accounts(id, connection_item_id, type, name, currency, raw_json, synced_at, bank_transfer_number, bank_branch, bank_account)
      VALUES ('acct-invest','item-1','BANK','Investment','BRL','{}','2026-06-10','341/0001/00011111-9','0001','00011111-9');
      UPDATE accounts SET bank_transfer_number='341/0001/00022222-0', bank_branch='0001', bank_account='00022222-0' WHERE id='acct-savings';
      UPDATE transactions SET payer_document_key='cnpj:12345678000199',receiver_document_key='cpf:11111111111';
      INSERT INTO transactions(id, account_id, occurred_at,amount_cents,currency,raw_json,synced_at,payer_document_key,receiver_document_key)
      VALUES ('tx-second','acct-checking','2026-06-10T10:00:00Z',-100000,'BRL','{}','2026-06-10','cnpj:12345678000199','cpf:22222222222'),
             ('tx-invest','acct-invest','2026-06-10T10:31:00Z',100000,'BRL','{}','2026-06-10','cnpj:12345678000199','cpf:11111111111');`);
    const update = db.prepare('UPDATE transactions SET raw_json = ? WHERE id = ?');
    for (const [id, accountNumber] of [
      ['tx-out', '00022222-0'],
      ['tx-second', '00011111-9'],
    ]) {
      update.run(
        JSON.stringify({
          paymentData: { receiver: { routingNumber: '341', branchNumber: '0001', accountNumber } },
        }),
        id ?? '',
      );
    }
  }

  async function proposals(db: DatabaseSync, anchor?: string) {
    const result: TransferPairProposal[] = [];
    await detectTransferGroups(db, {
      windowHours: 1,
      feeToleranceCents: 0,
      dryRun: true,
      ...(anchor ? { anchorTransactionId: anchor } : {}),
      onProposal: (pair) => {
        result.push(pair);
      },
    });
    return result;
  }

  it('returns the full 2x2 alternatives and ranks exact bank accounts above misleading documents', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      seedAlternatives(db);
      const all = await proposals(db);
      expect(all).toHaveLength(4);
      const second = await proposals(db, 'tx-second');
      expect(second.map((pair) => pair.destination.id)).toEqual(['tx-invest', 'tx-in']);
      expect(second[0]?.recipientAccountEvidence).toBe('match');
      expect(second[1]?.recipientAccountEvidence).toBe('conflict');
      expect(second[0]?.destination.accountName).toBe('Investment');
      expect(second[0]?.destination.currency).toBe('BRL');
      expect(documentRank(second[0] as TransferPairProposal)).toBe(-1);
      const automatic = await detectTransferGroups(db, {
        windowHours: 1,
        feeToleranceCents: 0,
        dryRun: false,
      });
      expect(automatic.groupsCreated).toBe(0);
      confirmTransferPairs(db, [second[0] as TransferPairProposal]);
      expect(await proposals(db, 'tx-second')).toEqual([]);
      expect((await proposals(db, 'tx-out')).map((pair) => pair.destination.id)).toEqual(['tx-in']);
    } finally {
      db.close();
    }
  });

  it('ranks agreement before missing documents and conflict, and never automatically links a conflict', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      seedAlternatives(db);
      db.exec(
        "UPDATE transactions SET raw_json='{}'; UPDATE transactions SET receiver_document_key=NULL WHERE id='tx-invest';",
      );
      const ranked = await proposals(db, 'tx-out');
      expect(ranked.map((pair) => pair.destination.id)).toEqual(['tx-in', 'tx-invest']);
      expect(documentRank(ranked[0] as TransferPairProposal)).toBe(2);
      db.exec(
        "DELETE FROM transactions WHERE id IN ('tx-second','tx-invest'); UPDATE transactions SET receiver_document_key='cpf:22222222222' WHERE id='tx-in';",
      );
      const summary = await detectTransferGroups(db, {
        windowHours: 1,
        feeToleranceCents: 0,
        dryRun: false,
      });
      expect(summary.groupsCreated).toBe(0);
    } finally {
      db.close();
    }
  });

  it('atomically rejects overlapping or stale pairs and cannot reuse a confirmed leg', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      seedAlternatives(db);
      const choices = await proposals(db, 'tx-out');
      expect(() => confirmTransferPairs(db, choices)).toThrow('already linked');
      expect(db.prepare('SELECT * FROM transfer_groups').all()).toEqual([]);
      const chosen = choices[0] as TransferPairProposal;
      db.exec("UPDATE transactions SET amount_cents=200000 WHERE id='tx-in';");
      expect(() => confirmTransferPairs(db, [chosen])).toThrow('stale or invalid');
      expect(db.prepare('SELECT * FROM transfer_groups').all()).toEqual([]);
      db.exec("UPDATE transactions SET amount_cents=100000 WHERE id='tx-in';");
      confirmTransferPairs(db, [chosen]);
      expect(() => confirmTransferPairs(db, [chosen])).toThrow('already linked');
      expect(db.prepare('SELECT * FROM transfer_groups').all()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('does not expand an explicitly empty filtered scope to the whole database', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      seedAlternatives(db);
      const result = await detectTransferGroups(db, {
        windowHours: 1,
        feeToleranceCents: 0,
        dryRun: true,
        transactionIds: [],
      });
      expect(result.candidatesScanned).toBe(0);
      expect(result.proposed).toBe(0);
    } finally {
      db.close();
    }
  });
});
