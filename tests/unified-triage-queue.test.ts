import { describe, expect, it } from 'vitest';
import type { TriageQueueItem } from '../src/annotation/assist-suggestions.js';
import { compareDuplicateTransactions } from '../src/db/transaction-duplicate-likeness.js';
import type {
  ReconciliationIssue,
  ReconciliationTransaction,
} from '../src/db/transaction-reconciliation.js';
import {
  buildUnifiedTriageQueue,
  nextTriageItemId,
  selectTriageItem,
} from '../src/web/triage-queue.js';

function transaction(id: string, occurred_at: string): ReconciliationTransaction {
  return {
    id,
    occurred_at,
    account_id: 'a',
    account_name: 'Bank',
    account_type: 'BANK',
    amount_in_account_currency_cents: -100,
    account_currency: 'BRL',
    currency: 'BRL',
    status: 'POSTED',
    deleted_at: null,
    description: id,
    installment: {
      hasEvidence: false,
      number: null,
      total: null,
      card: null,
      bill: null,
      purchaseDate: null,
    },
  };
}
function suggestion(entryId: string, occurredAt: string): TriageQueueItem {
  return {
    entryId,
    occurredAt,
    entryType: 'transaction',
    status: 'ok',
    proposal: null,
    examples: [],
    confidence: null,
    usedClassifier: false,
    embeddingModel: null,
    classifierModel: null,
    algorithmVersion: 2,
    computedAt: occurredAt,
    reviewStatus: 'pending',
    reviewedAt: null,
    accountId: 'a',
    localDate: '2026-12-10',
    merchantName: null,
    description: entryId,
    amountCents: -100,
    currency: 'BRL',
    accountCurrency: 'BRL',
    amountInAccountCurrencyCents: -100,
    categoryId: null,
    categoryOverrideId: null,
  };
}
function missing(
  id: string,
  time: string,
): Extract<ReconciliationIssue, { kind: 'missing_upstream' | 'upstream_uncertain' }> {
  return {
    kind: 'missing_upstream',
    transaction: transaction(id, time),
    related: null,
    observationRevision: 1,
    observation: { lastSeenAt: null, lastCheckedAt: null },
    recommendation: 'monitor',
    candidates: [],
    candidateSearchLimited: false,
    evidence: 'missing',
  };
}

describe('unified triage queue', () => {
  it('interleaves kinds by instant, not source order or timestamp spelling, with stable ties and one lifecycle group', () => {
    const issues: ReconciliationIssue[] = [
      missing('missing', '2026-12-10T10:00:00Z'),
      {
        kind: 'stale',
        transaction: transaction('status', '2026-12-10T12:00:00Z'),
        related: null,
        statusChangedAt: 'v1',
        evidence: 'PENDING → POSTED',
      },
      {
        kind: 'stale',
        transaction: transaction('status2', '2026-12-09T12:00:00Z'),
        related: null,
        statusChangedAt: 'v2',
        evidence: 'PENDING → POSTED',
      },
    ];
    const suggestions = [
      suggestion('older', '2026-12-09T12:00:00Z'),
      suggestion('same', '2026-12-10T07:00:00-03:00'),
      suggestion('newest', '2026-12-10T13:00:00Z'),
    ];
    const queue = buildUnifiedTriageQueue(suggestions, issues);
    expect(queue.map((item) => item.id)).toEqual([
      'classification:newest',
      'lifecycle',
      'classification:same',
      'missing_upstream:missing',
      'classification:older',
    ]);
    expect(buildUnifiedTriageQueue(suggestions.toReversed(), issues.toReversed())).toEqual(queue);
    expect(queue[1]).toMatchObject({
      kind: 'lifecycle',
      issues: [{ kind: 'stale' }, { kind: 'stale' }],
    });
  });
  it('renders a pair once when a missing observation also exposes the ordinary duplicate candidate', () => {
    const first = transaction('first', '2026-12-10T12:00:00Z');
    const second = transaction('second', '2026-12-10T13:00:00Z');
    const comparison = compareDuplicateTransactions(
      { ...first, raw_json: '{}' },
      { ...second, raw_json: '{}' },
    );
    const observation: ReconciliationIssue = {
      ...missing('first', first.occurred_at),
      kind: 'missing_upstream',
      observationRevision: 1,
      observation: { lastSeenAt: null, lastCheckedAt: null },
      related: null,
      recommendation: 'review_ambiguous',
      candidateSearchLimited: false,
      candidates: [{ transaction: second, comparison, evidence: 'similar_description' }],
    };
    const duplicate: ReconciliationIssue = {
      kind: 'possible_duplicate',
      transaction: first,
      related: second,
      comparison,
      evidence: 'similar_description',
    };
    expect(buildUnifiedTriageQueue([], [duplicate, observation]).map((item) => item.id)).toEqual([
      'missing_upstream:first',
    ]);
    expect(
      buildUnifiedTriageQueue(
        [suggestion('middle', '2026-12-10T12:30:00Z')],
        [duplicate, observation],
      ).map((item) => item.id),
    ).toEqual(['missing_upstream:first', 'classification:middle']);
    expect(
      buildUnifiedTriageQueue(
        [],
        [duplicate, { ...duplicate, transaction: second, related: first }],
      ).map((item) => item.id),
    ).toEqual(['duplicate:["first","second"]']);
    expect(
      buildUnifiedTriageQueue(
        [suggestion('classification', '2026-12-10T12:30:00Z')],
        [duplicate],
      ).map((item) => item.kind),
    ).toEqual(['reconciliation', 'classification']);
  });
  it('assigns reciprocal observation pairs one deterministic owner without dropping warnings', () => {
    const a = transaction('a', '2026-12-10T12:00:00Z');
    const b = transaction('b', '2026-12-10T13:00:00Z');
    const comparison = compareDuplicateTransactions(
      { ...a, raw_json: '{}' },
      { ...b, raw_json: '{}' },
    );
    const first = {
      ...missing('a', a.occurred_at),
      candidates: [{ transaction: b, comparison, evidence: 'similar_description' }],
    };
    const second = {
      ...missing('b', b.occurred_at),
      candidates: [{ transaction: a, comparison, evidence: 'similar_description' }],
    };
    const queue = buildUnifiedTriageQueue([], [first, second]);
    expect(queue).toEqual(buildUnifiedTriageQueue([], [second, first]));
    expect(queue.map((item) => item.id)).toEqual(['missing_upstream:a', 'missing_upstream:b']);
    expect(queue).toMatchObject([
      {
        candidatePairsElsewhere: 0,
        issue: {
          kind: 'missing_upstream',
          candidates: [{ transaction: { id: 'b' } }],
          observationRevision: 1,
        },
      },
      {
        candidatePairsElsewhere: 1,
        issue: { kind: 'missing_upstream', candidates: [], observationRevision: 1 },
      },
    ]);
    expect(first.candidates).toHaveLength(1);
    expect(second.candidates).toHaveLength(1);
  });
  it('navigates without dismissing, advances after removal, and tolerates an empty queue', () => {
    const queue = buildUnifiedTriageQueue(
      [suggestion('a', '2026-12-10'), suggestion('b', '2026-12-09')],
      [],
    );
    const next = nextTriageItemId(queue, 'classification:a');
    expect(next).toBe('classification:b');
    expect(selectTriageItem(queue, next)?.id).toBe('classification:b');
    expect(nextTriageItemId(queue, 'classification:b')).toBe('classification:a');
    expect(selectTriageItem(queue.slice(1), 'classification:a')?.id).toBe('classification:b');
    expect(queue).toHaveLength(2);
    expect(selectTriageItem([], null)).toBeNull();
    expect(nextTriageItemId([], 'none')).toBeNull();
  });
});
