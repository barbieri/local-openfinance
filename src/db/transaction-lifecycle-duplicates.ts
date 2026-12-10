import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { logger } from '../logger.js';
import { readRecord } from '../openfinance/money.js';
import { backupDatabase } from './database-health.js';
import { compareDuplicateInstallments } from './transaction-duplicate-installments.js';
import { decideDuplicatePair } from './transaction-duplicates.js';

type LifecycleRow = {
  id: string;
  account_id: string;
  occurred_at: string;
  amount_cents: number;
  amount_in_account_currency_cents: number;
  currency: string;
  description: string;
  payment_type: string | null;
  status: 'PENDING' | 'POSTED';
  deleted_at: string | null;
  raw_json: string;
};
export type LifecycleDuplicatePair = { pendingId: string; postedId: string };

const IMPORT_FIELDS = new Set([
  'id',
  'transactionId',
  'providerId',
  'status',
  'createdAt',
  'updatedAt',
  'order',
  'date',
  'amount',
  'amountInAccountCurrency',
]);

export function findExactLifecycleDuplicates(
  db: DatabaseSync,
  accountId?: string,
): LifecycleDuplicatePair[] {
  const rows = db
    .prepare(`
    SELECT * FROM transactions
    WHERE status IN ('PENDING', 'POSTED') AND description IS NOT NULL
      AND trim(description) <> '' AND (? IS NULL OR account_id = ?)
      AND account_id NOT IN (SELECT account_id FROM account_group_members WHERE is_canonical = 0)
  `)
    .all(accountId ?? null, accountId ?? null) as LifecycleRow[];
  return eligibleLifecyclePairs(db, groupLifecycleRows(rows));
}

function groupLifecycleRows(rows: LifecycleRow[]): Map<string, LifecycleRow[]> {
  const groups = new Map<string, LifecycleRow[]>();
  for (const row of rows) {
    const instant = Date.parse(row.occurred_at);
    if (!Number.isFinite(instant)) continue;
    const key = JSON.stringify([
      row.account_id,
      instant,
      row.amount_cents,
      row.amount_in_account_currency_cents,
      row.currency,
      row.description,
      row.payment_type,
    ]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function eligibleLifecyclePairs(
  db: DatabaseSync,
  groups: Map<string, LifecycleRow[]>,
): LifecycleDuplicatePair[] {
  const relationship = db.prepare(`
    SELECT 1 FROM transaction_duplicate_pairs
    WHERE first_id IN (?, ?) OR second_id IN (?, ?) LIMIT 1
  `);
  const pairs: LifecycleDuplicatePair[] = [];
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const pending = group.find((row) => row.status === 'PENDING');
    const posted = group.find((row) => row.status === 'POSTED');
    if (!pending || !posted || pending.deleted_at || posted.deleted_at) continue;
    if (relationship.get(pending.id, posted.id, pending.id, posted.id)) continue;
    const pendingRaw = parseRaw(pending.raw_json);
    const postedRaw = parseRaw(posted.raw_json);
    if (!pendingRaw || !postedRaw || !compatibleMetadata(pendingRaw, postedRaw, true)) continue;
    if (
      !compareDuplicateInstallments(pendingRaw, postedRaw, pending.description, posted.description)
        .automaticEligible
    )
      continue;
    pairs.push({ pendingId: pending.id, postedId: posted.id });
  }
  return pairs;
}

export function reconcileExactLifecycleDuplicates(
  db: DatabaseSync,
  accountId?: string,
): LifecycleDuplicatePair[] {
  if (findExactLifecycleDuplicates(db, accountId).length === 0) return [];
  const databasePath = db.location();
  if (databasePath) {
    backupDatabase(
      db,
      `${databasePath}.${Date.now()}-${randomUUID()}-before-exact-lifecycle-duplicates.sqlite`,
    );
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const pairs = findExactLifecycleDuplicates(db, accountId);
    for (const pair of pairs) {
      decideDuplicatePair(db, [pair.pendingId, pair.postedId], pair.postedId);
    }
    db.exec('COMMIT');
    logger.info(
      { rule: 'exact-pending-posted', pairs },
      'automatically reconciled lifecycle duplicates',
    );
    return pairs;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function parseRaw(value: string): Record<string, unknown> | null {
  try {
    return readRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function compatibleMetadata(a: unknown, b: unknown, topLevel = false): boolean {
  if ((a ?? null) === null || (b ?? null) === null) return true;
  const left = readRecord(a);
  const right = readRecord(b);
  if (left && right) {
    return Object.keys(left).every(
      (key) => (topLevel && IMPORT_FIELDS.has(key)) || compatibleMetadata(left[key], right[key]),
    );
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => compatibleMetadata(item, b[index]));
  }
  return a === b;
}
