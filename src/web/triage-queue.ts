import type { TriageQueueItem } from '../annotation/assist-suggestions.js';
import type { ReconciliationIssue } from '../db/transaction-reconciliation.js';

type LifecycleIssue = Extract<ReconciliationIssue, { kind: 'stale' }>;
export type UnifiedTriageItem = (
  | { readonly kind: 'classification'; readonly suggestion: TriageQueueItem }
  | {
      readonly kind: 'reconciliation';
      readonly candidatePairsElsewhere: number;
      readonly issue: Exclude<ReconciliationIssue, LifecycleIssue>;
    }
  | { readonly kind: 'lifecycle'; readonly issues: readonly LifecycleIssue[] }
) & { readonly id: string; readonly occurredAt: string };

export function reconciliationPairKey(first: string, second: string): string {
  return JSON.stringify([first, second].sort());
}

export function buildUnifiedTriageQueue(
  suggestions: readonly TriageQueueItem[],
  issues: readonly ReconciliationIssue[],
): UnifiedTriageItem[] {
  const owners = observationPairOwners(issues);
  const seenPairs = new Set<string>();
  const items: UnifiedTriageItem[] = suggestions.map((suggestion) => ({
    id: `classification:${suggestion.entryId}`,
    kind: 'classification',
    occurredAt: suggestion.occurredAt,
    suggestion,
  }));
  const lifecycle = issues
    .filter((issue) => issue.kind === 'stale')
    .sort(
      (a, b) =>
        compareOccurrence(a.transaction.occurred_at, b.transaction.occurred_at) ||
        a.transaction.id.localeCompare(b.transaction.id),
    );
  for (const issue of issues) {
    if (issue.kind === 'stale') continue;
    const item = reconciliationQueueItem(issue, owners, seenPairs);
    if (item) items.push(item);
  }
  if (lifecycle.length > 0)
    items.push({
      id: 'lifecycle',
      kind: 'lifecycle',
      occurredAt: lifecycle[0]?.transaction.occurred_at ?? '',
      issues: lifecycle,
    });
  return items.sort(
    (a, b) => compareOccurrence(a.occurredAt, b.occurredAt) || a.id.localeCompare(b.id),
  );
}

function observationPairOwners(issues: readonly ReconciliationIssue[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const issue of issues) {
    if (!('observation' in issue)) continue;
    const owner = `${issue.kind}:${issue.transaction.id}`;
    for (const candidate of issue.candidates) {
      const pair = reconciliationPairKey(issue.transaction.id, candidate.transaction.id);
      const previous = owners.get(pair);
      if (!previous || owner < previous) owners.set(pair, owner);
    }
  }
  return owners;
}

function reconciliationQueueItem(
  issue: Exclude<ReconciliationIssue, LifecycleIssue>,
  owners: ReadonlyMap<string, string>,
  seenPairs: Set<string>,
): UnifiedTriageItem | null {
  let id = `${issue.kind}:${issue.transaction.id}`;
  if (issue.kind === 'possible_duplicate') {
    const pair = reconciliationPairKey(issue.transaction.id, issue.related.id);
    if (owners.has(pair) || seenPairs.has(pair)) return null;
    seenPairs.add(pair);
    id = `duplicate:${pair}`;
  }
  const candidates =
    'observation' in issue
      ? issue.candidates.filter(
          (candidate) =>
            owners.get(reconciliationPairKey(issue.transaction.id, candidate.transaction.id)) ===
            id,
        )
      : [];
  return {
    id,
    kind: 'reconciliation',
    occurredAt: [issue.related, ...candidates.map((candidate) => candidate.transaction)].reduce(
      (latest, transaction) =>
        transaction ? latestOccurrence(latest, transaction.occurred_at) : latest,
      issue.transaction.occurred_at,
    ),
    candidatePairsElsewhere:
      'observation' in issue ? issue.candidates.length - candidates.length : 0,
    issue: 'observation' in issue ? { ...issue, candidates } : issue,
  };
}

function compareOccurrence(first: string, second: string): number {
  return Date.parse(second) - Date.parse(first);
}

function latestOccurrence(first: string, second: string): string {
  return compareOccurrence(first, second) <= 0 ? first : second;
}

export function selectTriageItem(
  items: readonly UnifiedTriageItem[],
  selectedId: string | null,
): UnifiedTriageItem | null {
  return items.find((item) => item.id === selectedId) ?? items[0] ?? null;
}

export function nextTriageItemId(
  items: readonly UnifiedTriageItem[],
  currentId: string,
): string | null {
  const index = items.findIndex((item) => item.id === currentId);
  return items[(index + 1) % items.length]?.id ?? null;
}
