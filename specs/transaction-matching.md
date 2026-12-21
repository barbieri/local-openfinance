
# Transfer candidate review

GET /api/transfers/suggestions/:transactionId returns
{ suggestions: ApiTransferPairProposal[], suggestion: ApiTransferPairProposal | null }.
When no candidates remain, the compatibility response is `{ suggestion: null }`.
The singular field is compatibility-only. All viable unlinked pairs are returned,
ranked by recipient bank/branch/account evidence, comparable payer/receiver
document keys, then amount/time confidence.
Missing document keys are unknown, never matches; conflicting provider documents
lower ranking but do not remove plausible alternatives. Legs expose nullable
payerDocumentKey and receiverDocumentKey. Automatic noninteractive detection
does not choose edges sharing either leg with another candidate, or pairs with
any conflicting document or recipient-account evidence. Manual explicit linking can override document
conflicts. Writes check for linked legs inside the atomic write; confirmation
reloads the current pair and rejects invalid, stale or reused legs, including
duplicate legs in the same batch.

Suggestions are loaded within the anchor transaction's time, amount tolerance,
and currency bounds. Global detection stops traversing once the chronological
window ends. Currency mismatches cannot be confirmed as detected pairs.
Legs include accountName and currency. Proposals include
recipientAccountEvidence with values match, conflict, or unknown. A complete
bank routing number, branch, and account tuple from `paymentData.receiver.routingNumber`, `branchNumber`, and `accountNumber` is
compared with the destination account tuple. Account evidence ranks before
document evidence; missing tuple components are unknown. Account numbers alone
are never compared across banks.

Detected-pair confirmation returns HTTP 409 for reused or invalid pairs.
An explicitly empty filter scope never expands into a whole-database scan.
