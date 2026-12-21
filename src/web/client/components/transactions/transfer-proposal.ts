export type TransferLeg = {
  readonly accountName?: string;
  readonly currency?: string;
  readonly payerDocumentKey?: string | null;
  readonly receiverDocumentKey?: string | null;
  readonly accountType?: string;
  readonly id: string;
  readonly accountId: string;
  readonly occurredAt: string;
  readonly amountCents: number;
  readonly merchantName: string | null;
  readonly description: string | null;
};

export type TransferPairProposal = {
  readonly source: TransferLeg;
  readonly destination: TransferLeg;
  readonly kind: string;
  readonly confidence: number;
  readonly amountConfidence: number;
  readonly timeConfidence: number;
  readonly recipientAccountEvidence?: 'match' | 'conflict' | 'unknown';
};

export function documentEvidence(
  proposal: TransferPairProposal,
): 'conflict' | 'agreement' | 'missing' {
  const { source, destination } = proposal;
  const comparisons = [
    [source.payerDocumentKey, destination.payerDocumentKey],
    [source.receiverDocumentKey, destination.receiverDocumentKey],
  ];
  if (comparisons.some(([a, b]) => a && b && a !== b)) return 'conflict';
  return comparisons.every(([a, b]) => a && b) ? 'agreement' : 'missing';
}

export function canLinkAll(proposals: readonly TransferPairProposal[]): boolean {
  const ids = proposals.flatMap((pair) => [pair.source.id, pair.destination.id]);
  return (
    new Set(ids).size === ids.length &&
    proposals.every(
      (pair) =>
        documentEvidence(pair) !== 'conflict' && pair.recipientAccountEvidence !== 'conflict',
    )
  );
}
