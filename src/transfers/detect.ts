import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { VISIBLE_ACCOUNT_TRANSACTIONS_WHERE } from '../db/account-links.js';
import {
  TransactionNotActiveError,
  withActiveTransactionWrite,
} from '../db/active-transaction-write.js';
import { resolveAccountDisplayName } from '../db/connection-labels.js';
import { TRANSACTION_ACCOUNT_AMOUNT_CENTS_SQL } from '../db/transaction-foreign-amount.js';
import { mapInParallel } from '../utils/map-in-parallel.js';
import {
  DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
  DEFAULT_TRANSFER_WINDOW_HOURS,
  scoreTransferPairComponents,
} from './score.js';

export {
  DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
  DEFAULT_TRANSFER_WINDOW_HOURS,
  formatTransferConfidencePercent,
} from './score.js';

export class TransferPairConflictError extends Error {}

export type TransferKind = 'internal_transfer' | 'investment_funding' | 'bill_payment';

export type TransferLeg = {
  readonly accountType?: string;
  readonly accountName?: string;
  readonly currency?: string;
  readonly payerDocumentKey?: string | null;
  readonly receiverDocumentKey?: string | null;
  readonly id: string;
  readonly accountId: string;
  readonly occurredAt: string;
  readonly amountCents: number;
  readonly merchantName: string | null;
  readonly description: string | null;
};

export type TransferPairProposal = {
  readonly source: TransactionCandidate;
  readonly destination: TransactionCandidate;
  readonly kind: TransferKind;
  readonly confidence: number;
  readonly amountConfidence: number;
  readonly timeConfidence: number;
  readonly recipientAccountEvidence?: 'match' | 'conflict' | 'unknown';
};

export type ApiTransferPairProposal = {
  readonly source: TransferLeg;
  readonly destination: TransferLeg;
  readonly kind: TransferKind;
  readonly confidence: number;
  readonly amountConfidence: number;
  readonly timeConfidence: number;
  readonly recipientAccountEvidence?: 'match' | 'conflict' | 'unknown';
};

export function toTransferLeg(candidate: TransactionCandidate): TransferLeg {
  return {
    id: candidate.id,
    accountId: candidate.accountId,
    accountType: candidate.accountType,
    accountName: candidate.accountName ?? candidate.accountId,
    currency: candidate.currency ?? 'BRL',
    payerDocumentKey: candidate.payerDocumentKey ?? null,
    receiverDocumentKey: candidate.receiverDocumentKey ?? null,
    occurredAt: candidate.occurredAt,
    amountCents: candidate.amountCents,
    merchantName: candidate.merchantName,
    description: candidate.description,
  };
}

export function toApiTransferPairProposal(proposal: TransferPairProposal): ApiTransferPairProposal {
  return {
    source: toTransferLeg(proposal.source),
    destination: toTransferLeg(proposal.destination),
    kind: proposal.kind,
    confidence: proposal.confidence,
    amountConfidence: proposal.amountConfidence,
    timeConfidence: proposal.timeConfidence,
    recipientAccountEvidence: proposal.recipientAccountEvidence ?? 'unknown',
  };
}

export function normalizeTransferConfirmBody(body: unknown): unknown {
  if (!body || typeof body !== 'object' || !('pairs' in body) || !Array.isArray(body.pairs)) {
    return body;
  }

  return {
    pairs: body.pairs.map((pair) => normalizeTransferPairProposal(pair)),
  };
}

function normalizeTransferPairProposal(pair: unknown): unknown {
  if (!pair || typeof pair !== 'object') {
    return pair;
  }

  const record = pair as Record<string, unknown>;
  return {
    source: normalizeTransferLeg(record['source']),
    destination: normalizeTransferLeg(record['destination']),
    kind: record['kind'],
    confidence: record['confidence'],
    amountConfidence: record['amountConfidence'],
    timeConfidence: record['timeConfidence'],
  };
}

function normalizeTransferLeg(leg: unknown): TransferLeg | unknown {
  if (!leg || typeof leg !== 'object') {
    return leg;
  }

  const record = leg as Record<string, unknown>;
  return {
    id: record['id'],
    accountId: record['accountId'],
    occurredAt: record['occurredAt'],
    amountCents: record['amountCents'],
    merchantName: record['merchantName'] ?? null,
    description: record['description'] ?? null,
  };
}

export type DetectTransfersOptions = {
  readonly windowHours: number;
  readonly feeToleranceCents: number;
  readonly dryRun: boolean;
  readonly confirmPair?: ((proposal: TransferPairProposal) => Promise<boolean>) | undefined;
  readonly anchorTransactionId?: string;
  readonly transactionIds?: readonly string[] | undefined;
  readonly dateRange?:
    | { readonly startDate: string | null; readonly endDate: string | null }
    | undefined;
  readonly onProposal?: ((proposal: TransferPairProposal) => void) | undefined;
  readonly singlePair?: TransferPairProposal | undefined;
  readonly manualPair?: { readonly sourceId: string; readonly destinationId: string } | undefined;
};

export type DetectTransfersSummary = {
  readonly groupsCreated: number;
  readonly membersLinked: number;
  readonly candidatesScanned: number;
  readonly proposed: number;
  readonly skipped: number;
};

type TransactionCandidate = {
  readonly receiverAccount?: string | null;
  readonly ownAccount?: string | null;
  readonly currency?: string;
  readonly accountName?: string;
  readonly id: string;
  readonly accountId: string;
  readonly accountType: string;
  readonly payerDocumentKey?: string | null;
  readonly receiverDocumentKey?: string | null;
  readonly occurredAt: string;
  readonly amountCents: number;
  readonly merchantName: string | null;
  readonly description: string | null;
};

type LinkState = {
  groupsCreated: number;
  membersLinked: number;
  proposed: number;
  skipped: number;
  linked: Set<string>;
};

export async function detectTransferGroups(
  db: DatabaseSync,
  options: DetectTransfersOptions,
): Promise<DetectTransfersSummary> {
  if (options.manualPair) {
    return linkManualPair(db, options.manualPair);
  }

  if (options.singlePair) {
    if (options.dryRun) {
      options.onProposal?.(options.singlePair);
      return {
        groupsCreated: 0,
        membersLinked: 0,
        candidatesScanned: 0,
        proposed: 1,
        skipped: 0,
      };
    }
    const confirmed = options.confirmPair ? await options.confirmPair(options.singlePair) : true;
    if (confirmed) {
      return confirmTransferPairs(db, [options.singlePair]);
    }
    return {
      groupsCreated: 0,
      membersLinked: 0,
      candidatesScanned: 0,
      proposed: 1,
      skipped: 1,
    };
  }

  const candidates = loadUnlinkedTransactions(db, options);
  const state: LinkState = {
    groupsCreated: 0,
    membersLinked: 0,
    proposed: 0,
    skipped: 0,
    linked: new Set<string>(),
  };
  await processCandidates(db, candidates, options, state);

  return {
    groupsCreated: state.groupsCreated,
    membersLinked: state.membersLinked,
    candidatesScanned: candidates.length,
    proposed: state.proposed,
    skipped: state.skipped,
  };
}

function collectProposals(
  candidates: readonly TransactionCandidate[],
  options: DetectTransfersOptions,
): TransferPairProposal[] {
  const windowMs = options.windowHours * 60 * 60 * 1000;
  const proposals: TransferPairProposal[] = [];
  const anchor = candidates.find((candidate) => candidate.id === options.anchorTransactionId);
  const addPair = (left: TransactionCandidate, right: TransactionCandidate) => {
    if (isOppositeTransferPair(left, right, windowMs, options.feeToleranceCents)) {
      proposals.push(buildProposal(left, right, windowMs, options.feeToleranceCents));
    }
  };
  if (options.anchorTransactionId) {
    if (anchor) for (const candidate of candidates) addPair(anchor, candidate);
    return proposals;
  }
  for (const [index, left] of candidates.entries()) {
    for (let j = index + 1; j < candidates.length; j++) {
      const right = candidates[j];
      if (!right) continue;
      if (Date.parse(right.occurredAt) - Date.parse(left.occurredAt) > windowMs) break;
      addPair(left, right);
    }
  }
  return proposals;
}

function countProposalLegs(proposals: readonly TransferPairProposal[]): Map<string, number> {
  const uses = new Map<string, number>();
  for (const proposal of proposals) {
    for (const id of [proposal.source.id, proposal.destination.id]) {
      uses.set(id, (uses.get(id) ?? 0) + 1);
    }
  }
  return uses;
}

async function processCandidates(
  db: DatabaseSync,
  candidates: readonly TransactionCandidate[],
  options: DetectTransfersOptions,
  state: LinkState,
): Promise<void> {
  const proposals = collectProposals(candidates, options);
  proposals.sort(
    (a, b) =>
      accountRank(b) - accountRank(a) ||
      documentRank(b) - documentRank(a) ||
      b.confidence - a.confidence ||
      a.source.id.localeCompare(b.source.id) ||
      a.destination.id.localeCompare(b.destination.id),
  );
  const uses = countProposalLegs(proposals);
  await mapInParallel(
    proposals,
    async (proposal) => {
      if (state.linked.has(proposal.source.id) || state.linked.has(proposal.destination.id)) return;
      const ambiguous =
        (uses.get(proposal.source.id) ?? 0) > 1 || (uses.get(proposal.destination.id) ?? 0) > 1;
      const needsReview = ambiguous || documentRank(proposal) < 0 || accountRank(proposal) < 0;
      if (!options.dryRun && !options.confirmPair && needsReview) {
        state.proposed += 1;
        state.skipped += 1;
        options.onProposal?.(proposal);
        return;
      }
      if (await confirmTransferProposal(proposal, options, state)) {
        persistTransferPair(db, proposal.source, proposal.destination, proposal, false, state);
      }
    },
    1,
  );
}

function accountRank(pair: TransferPairProposal): number {
  return pair.recipientAccountEvidence === 'match'
    ? 1
    : pair.recipientAccountEvidence === 'conflict'
      ? -1
      : 0;
}

function recipientEvidence(
  source: TransactionCandidate,
  destination: TransactionCandidate,
): 'match' | 'conflict' | 'unknown' {
  if (!source.receiverAccount || !destination.ownAccount) return 'unknown';
  return source.receiverAccount === destination.ownAccount ? 'match' : 'conflict';
}

function accountIdentity(bank: unknown, branch: unknown, account: unknown): string | null {
  const routing = typeof bank === 'string' ? bank.split('/')[0] : bank;
  const parts = [routing, branch, account].map((value) =>
    String(value ?? '')
      .replace(/\D/g, '')
      .replace(/^0+(?=\d)/, ''),
  );
  return parts.every(Boolean) ? parts.join('/') : null;
}

function receiverAccount(raw: unknown): string | null {
  try {
    const receiver = JSON.parse(String(raw ?? '{}'))?.paymentData?.receiver;
    return accountIdentity(
      receiver?.routingNumber,
      receiver?.branchNumber,
      receiver?.accountNumber,
    );
  } catch {
    return null;
  }
}

export function documentRank(pair: TransferPairProposal): number {
  let rank = 0;
  for (const key of ['payerDocumentKey', 'receiverDocumentKey'] as const) {
    const source = pair.source[key];
    const destination = pair.destination[key];
    if (source && destination && source !== destination) return -1;
    if (source && destination) rank += 1;
  }
  return rank;
}

async function confirmTransferProposal(
  proposal: TransferPairProposal,
  options: DetectTransfersOptions,
  state: LinkState,
): Promise<boolean> {
  state.proposed += 1;
  if (options.dryRun) {
    options.onProposal?.(proposal);
    state.skipped += 1;
    return false;
  }
  if (!options.confirmPair) {
    return true;
  }

  const confirmed = await options.confirmPair(proposal);
  if (!confirmed) {
    state.skipped += 1;
    return false;
  }

  return true;
}

function buildProposal(
  left: TransactionCandidate,
  right: TransactionCandidate,
  windowMs: number,
  feeToleranceCents: number,
): TransferPairProposal {
  const source = left.amountCents < 0 ? left : right;
  const destination = left.amountCents < 0 ? right : left;
  const score = scoreTransferPairComponents(
    {
      amountCentsLeft: left.amountCents,
      amountCentsRight: right.amountCents,
      occurredAtLeft: left.occurredAt,
      occurredAtRight: right.occurredAt,
    },
    { maxAmountDiffCents: feeToleranceCents, maxTimeMs: windowMs },
  );
  return {
    source,
    destination,
    kind: inferTransferKind(left, right),
    recipientAccountEvidence: recipientEvidence(source, destination),
    confidence: score.confidence,
    amountConfidence: score.amount,
    timeConfidence: score.time,
  };
}

function persistTransferPair(
  db: DatabaseSync,
  left: TransactionCandidate,
  right: TransactionCandidate,
  proposal: TransferPairProposal,
  dryRun: boolean,
  state: LinkState,
): boolean {
  if (dryRun) {
    state.groupsCreated += 1;
    state.membersLinked += 2;
    state.linked.add(left.id);
    state.linked.add(right.id);
    return true;
  }

  try {
    withActiveTransactionWrite(db, [left.id, right.id], () => {
      persistTransferPairUnchecked(db, left, right, proposal, state);
      return undefined;
    });
    return true;
  } catch (error) {
    if (error instanceof TransactionNotActiveError) {
      state.skipped += 1;
      return false;
    }
    throw error;
  }
}

function persistTransferPairUnchecked(
  db: DatabaseSync,
  left: TransactionCandidate,
  right: TransactionCandidate,
  proposal: TransferPairProposal,
  state: LinkState,
): void {
  if (
    left.id === right.id ||
    left.accountId === right.accountId ||
    left.amountCents * right.amountCents >= 0 ||
    state.linked.has(left.id) ||
    state.linked.has(right.id) ||
    db
      .prepare(
        "SELECT 1 FROM transfer_group_members WHERE entry_type = 'transaction' AND entry_id IN (?, ?)",
      )
      .get(left.id, right.id)
  ) {
    throw new TransferPairConflictError('Transfer legs are invalid or already linked');
  }
  const groupId = randomUUID();
  const now = new Date().toISOString();

  db.prepare(
    `INSERT INTO transfer_groups (id, kind, confidence, notes, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(groupId, proposal.kind, proposal.confidence, null, now);

  insertTransferMember(db, groupId, proposal.source.id, 'source');
  insertTransferMember(db, groupId, proposal.destination.id, 'destination');
  state.groupsCreated += 1;
  state.membersLinked += 2;
  state.linked.add(left.id);
  state.linked.add(right.id);
}

export function confirmTransferPairs(
  db: DatabaseSync,
  pairs: readonly TransferPairProposal[],
): DetectTransfersSummary {
  const state: LinkState = {
    groupsCreated: 0,
    membersLinked: 0,
    proposed: pairs.length,
    skipped: 0,
    linked: new Set<string>(),
  };
  const transactionIds = pairs.flatMap((pair) => [pair.source.id, pair.destination.id]);
  withActiveTransactionWrite(db, transactionIds, () => {
    for (const pair of pairs) {
      const source = loadTransactionCandidateById(db, pair.source.id);
      const destination = loadTransactionCandidateById(db, pair.destination.id);
      if (!source || !destination) {
        throw new TransactionNotActiveError([pair.source.id, pair.destination.id]);
      }
      if (
        source.amountCents >= 0 ||
        destination.amountCents <= 0 ||
        !isOppositeTransferPair(
          source,
          destination,
          DEFAULT_TRANSFER_WINDOW_HOURS * 3600000,
          DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
        )
      ) {
        throw new TransferPairConflictError('Transfer pair is stale or invalid');
      }
      persistTransferPairUnchecked(
        db,
        source,
        destination,
        { ...pair, source, destination },
        state,
      );
    }
    return undefined;
  });
  return {
    groupsCreated: state.groupsCreated,
    membersLinked: state.membersLinked,
    candidatesScanned: 0,
    proposed: state.proposed,
    skipped: state.skipped,
  };
}

function loadUnlinkedTransactions(
  db: DatabaseSync,
  options: DetectTransfersOptions = {
    windowHours: 1,
    feeToleranceCents: 100,
    dryRun: false,
  },
): TransactionCandidate[] {
  if (options.transactionIds?.length === 0) return [];
  const params: unknown[] = [];
  let extraWhere = '';
  if (options.anchorTransactionId) {
    const anchor = loadTransactionCandidateById(db, options.anchorTransactionId);
    if (!anchor) return [];
    const time = Date.parse(anchor.occurredAt);
    if (!Number.isFinite(time)) return [];
    extraWhere +=
      ' AND julianday(t.occurred_at) BETWEEN julianday(?) AND julianday(?) AND ABS(ABS(' +
      TRANSACTION_ACCOUNT_AMOUNT_CENTS_SQL +
      ') - ?) <= ? AND t.currency = ?';
    params.push(
      new Date(time - options.windowHours * 3600000).toISOString(),
      new Date(time + options.windowHours * 3600000).toISOString(),
      Math.abs(anchor.amountCents),
      options.feeToleranceCents,
      anchor.currency,
    );
  }

  if (options.transactionIds && options.transactionIds.length > 0) {
    extraWhere += ` AND t.id IN (${options.transactionIds.map(() => '?').join(', ')})`;
    params.push(...options.transactionIds);
  }

  if (options.dateRange?.startDate) {
    extraWhere += ' AND date(t.occurred_at) >= date(?)';
    params.push(options.dateRange.startDate);
  }

  if (options.dateRange?.endDate) {
    extraWhere += ' AND date(t.occurred_at) <= date(?)';
    params.push(options.dateRange.endDate);
  }

  const accountNames = new Map<string, string>();
  return db
    .prepare(
      `SELECT t.id, t.account_id, t.occurred_at, ${TRANSACTION_ACCOUNT_AMOUNT_CENTS_SQL} AS amount_cents,
              t.merchant_name, t.description, t.payer_document_key, t.receiver_document_key,
              a.type AS account_type, t.currency, t.raw_json, a.bank_transfer_number, a.bank_branch, a.bank_account
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       WHERE a.type = 'BANK'
       AND NOT EXISTS (
         SELECT 1 FROM transfer_group_members tgm
         WHERE tgm.entry_type = 'transaction' AND tgm.entry_id = t.id
       )
       AND ${VISIBLE_ACCOUNT_TRANSACTIONS_WHERE}
       AND t.deleted_at IS NULL${extraWhere}
       ORDER BY julianday(t.occurred_at) ASC, t.id ASC`,
    )
    .all(...(params as never[]))
    .map((row) => mapTransactionCandidate(db, row as Record<string, unknown>, accountNames));
}

function linkManualPair(
  db: DatabaseSync,
  pair: { readonly sourceId: string; readonly destinationId: string },
): DetectTransfersSummary {
  const source = loadTransactionCandidateById(db, pair.sourceId);
  const destination = loadTransactionCandidateById(db, pair.destinationId);
  if (!source || !destination) {
    return {
      groupsCreated: 0,
      membersLinked: 0,
      candidatesScanned: 0,
      proposed: 0,
      skipped: 1,
    };
  }

  const proposal = buildProposal(
    source,
    destination,
    DEFAULT_TRANSFER_WINDOW_HOURS * 60 * 60 * 1000,
    DEFAULT_TRANSFER_FEE_TOLERANCE_CENTS,
  );
  const state: LinkState = {
    groupsCreated: 0,
    membersLinked: 0,
    proposed: 1,
    skipped: 0,
    linked: new Set<string>(),
  };
  persistTransferPair(db, source, destination, proposal, false, state);
  return {
    groupsCreated: state.groupsCreated,
    membersLinked: state.membersLinked,
    candidatesScanned: 2,
    proposed: 1,
    skipped: state.skipped,
  };
}

function loadTransactionCandidateById(db: DatabaseSync, id: string): TransactionCandidate | null {
  const row = db
    .prepare(
      `SELECT t.id, t.account_id, t.occurred_at, ${TRANSACTION_ACCOUNT_AMOUNT_CENTS_SQL} AS amount_cents,
              t.merchant_name, t.description, t.payer_document_key, t.receiver_document_key,
              a.type AS account_type, t.currency, t.raw_json, a.bank_transfer_number, a.bank_branch, a.bank_account
       FROM transactions t
       JOIN accounts a ON a.id = t.account_id
       WHERE t.id = ? AND t.deleted_at IS NULL`,
    )
    .get(id) as Record<string, unknown> | undefined;

  if (!row) {
    return null;
  }

  return mapTransactionCandidate(db, row, new Map());
}

function mapTransactionCandidate(
  db: DatabaseSync,
  row: Record<string, unknown>,
  accountNames: Map<string, string>,
): TransactionCandidate {
  const accountId = String(row['account_id']);
  let accountName = accountNames.get(accountId);
  if (accountName === undefined) {
    accountName = resolveAccountDisplayName(db, accountId);
    accountNames.set(accountId, accountName);
  }
  return {
    receiverAccount: receiverAccount(row['raw_json']),
    ownAccount: accountIdentity(
      row['bank_transfer_number'],
      row['bank_branch'],
      row['bank_account'],
    ),
    id: String(row['id']),
    accountId: String(row['account_id']),
    accountType: String(row['account_type']),
    currency: String(row['currency']),
    accountName,
    payerDocumentKey: row['payer_document_key'] as string | null,
    receiverDocumentKey: row['receiver_document_key'] as string | null,
    occurredAt: String(row['occurred_at']),
    amountCents: Number(row['amount_cents']),
    merchantName: typeof row['merchant_name'] === 'string' ? row['merchant_name'] : null,
    description: typeof row['description'] === 'string' ? row['description'] : null,
  };
}

function isOppositeTransferPair(
  left: TransactionCandidate,
  right: TransactionCandidate,
  windowMs: number,
  feeToleranceCents: number,
): boolean {
  if (
    left.currency !== right.currency ||
    left.id === right.id ||
    left.accountId === right.accountId
  ) {
    return false;
  }

  if (left.accountType !== 'BANK' || right.accountType !== 'BANK') {
    return false;
  }

  if (Math.sign(left.amountCents) === Math.sign(right.amountCents) || left.amountCents === 0) {
    return false;
  }

  const amountDelta = Math.abs(Math.abs(left.amountCents) - Math.abs(right.amountCents));
  if (amountDelta > feeToleranceCents) {
    return false;
  }

  const timeDelta = Math.abs(Date.parse(left.occurredAt) - Date.parse(right.occurredAt));
  return timeDelta <= windowMs;
}

function inferTransferKind(left: TransactionCandidate, right: TransactionCandidate): TransferKind {
  const accountTypes = new Set([left.accountType, right.accountType]);
  if (accountTypes.has('CREDIT')) {
    return 'bill_payment';
  }

  const text = `${left.description ?? ''} ${right.description ?? ''}`.toLowerCase();
  if (text.includes('invest') || text.includes('aplic') || text.includes('resgate')) {
    return 'investment_funding';
  }

  return 'internal_transfer';
}

function insertTransferMember(
  db: DatabaseSync,
  groupId: string,
  entryId: string,
  role: 'source' | 'destination' | 'fee',
): void {
  db.prepare(
    `INSERT INTO transfer_group_members (group_id, entry_type, entry_id, role)
     VALUES (?, 'transaction', ?, ?)`,
  ).run(groupId, entryId, role);
}

export function formatTransferLeg(db: DatabaseSync, leg: TransactionCandidate): string {
  const amount = (leg.amountCents / 100).toFixed(2);
  const account = resolveAccountDisplayName(db, leg.accountId);
  const description = leg.description ?? '(no description)';
  return `${account} · BRL ${amount} · ${leg.occurredAt}\n  ${description}`;
}
