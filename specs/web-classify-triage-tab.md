# Web Classify Triage Tab

## Scope

The Classify triage tab reviews precomputed classification suggestions one
transaction at a time.

Implementation:

- `src/web/client/pages/ClassifyTriagePage.tsx`
- `src/web/client/components/classify-triage/PrecomputeProgressView.tsx`
- `src/web/client/components/transactions/TransactionEditPanel.tsx`
- `src/web/server/job-routes.ts`
- `src/web/server/triage-present.ts`

## Queue

The tab fetches queue and stats:

- `GET /api/classify/triage?limit=1&offset=0`
- `GET /api/classify/triage/stats`

The queue renders one item at a time.

Each queue item uses the shared `TransactionEditPanel` with `mode=triage`.

The transaction details are fetched from:

- `GET /api/transactions/:id`

Locale is included through `withLocaleQuery()`.

## Accept and skip

Accept saves through:

- `POST /api/classify/triage/:id/apply`

Skip dismisses through:

- `POST /api/classify/triage/:id/dismiss`

Accept persists:

- Open Finance category override id
- annotation category id
- annotation subcategory id
- label ids
- notes
- reasoning

Category select ids are normalized with `resolveStoredCategorySelectId()`.

## Installments

Accept can apply classification to installment siblings.

The installment sibling checkbox is checked by default for installment rows.

When applied, the success toast reports the total installment count.
It includes an action that opens the classified transaction in a new tab.

The transaction editor action area stays visible at the bottom while the
editor content scrolls.

The triage editor content stays top aligned, with any extra space between the
raw JSON and the action area. The action area sits at the viewport bottom even
when the content is shorter than the available height. The action area does not
move when the next transaction has different content. On short screens the page can scroll while
the actions remain sticky at the viewport bottom.

## Precompute controls

The tab can start precompute through:

- `POST /api/jobs/precompute`

The Clear existing checkbox sends `clear-pending=true`.

Clear existing deletes pending suggestions and recomputes all.

Abort uses:

- `POST /api/jobs/abort`

Progress is shown with `PrecomputeProgressView`.

Precompute (and any shared background job) failures use the same detailed
error surface as Sync: multi-line `JobErrorBanner` plus a toast with
`whitespace-pre-wrap` so network/provider messages remain readable and
actionable.

## Precompute behavior

Auto precompute after web/CLI sync, unless opted out, prepares suggestions for
unannotated transactions that do not already have a pending suggestion.

Deleted transactions are excluded from the triage queue and precompute work.

Before precompute, sync detects internal-transfer proposals among the newly synced
transactions and transactions from the preceding day. A proposal appears
in the triage editor before classification.
Confirming a proposal refreshes the transaction detail so the proposed transfer
card changes to the linked transfer card in the current triage item.

Precompute skips entries already marked applied or dismissed so triage does not
repeat the same transaction.

Pending suggestions created by an older assist-algorithm version are recomputed
once; applied and dismissed suggestions remain untouched.

## Assist classifier constraints

Assist classifier prompt exposes at most 3 label ids ranked from similar
examples.

The model `labelIds` output is capped at 3.

Tier order:

1. Counterparty document heuristic (same account, then other accounts).
   Stores/considers payer + receiver + merchant; a match requires a shared key
   that is a counterparty for at least one side (not self-CPF alone on debits).
   Documentary matches retain two years of history.
2. Merchant heuristic.
3. Strong example copy.
4. Classifier LLM only when needed.

An exact same-account merchant match takes precedence over a shared document
when the document also identifies a different payment flow, such as salary and
dividend payments from the same company.

Merchant-name recall may also retain two years of same-account history, but a
name with conflicting prior classifications is not copied heuristically. This
prevents payment proxies from inheriting an arbitrary past purchase; the
classifier receives the conflicting examples and may resolve the target or
abstain.

Example-copy tiers copy notes when peer match is exact, or when
merchant/embedding match is very strong.

`sanitizeAssistNotes` drops notes that fuzzy-match an example note while the
target transaction differs.

Keeping an echoed example note requires at least 0.95 merchant/description
similarity.

Assist note proposals are also dropped when they:

- are fuzzy-similar to the transaction description
- are fuzzy-similar to the merchant
- echo the assist classifier prompt

Prompt leakage detection lives in:

- `src/annotation/assist-classifier-prompt.ts`

It derives prefixes and instruction lines from `buildAssistClassifierPrompt()`,
strips markdown list markers, and compares case-insensitively.

Embedding feature text includes:

- `payment_receiver_name`
- normalized `payer_document` / `receiver_document` / `merchant_document`
  (`cpf:…` / `cnpj:…`)
- `peer_documents`
- `payee_mcc`
- `payee_mcc_name`
- amount sign/bucket (not exact cents)

Requires `annotation.embedding` in config.

## Transaction reconciliation

The tab also loads `GET /api/transaction-reconciliation` independently from
classification suggestions. It exposes refreshed lifecycle status, missing
upstream, inconclusive upstream checks, and possible duplicate pairs. A degraded
provider response is not proof of deletion or supersession.

Ordinary nearby candidates require the same visible account, signed account-currency amount,
source currency, and timestamps within three days. Supporting evidence includes
description likeness, compatible receiver documents, card-payment metadata, or
a shared nonempty provider reference. Shared provider references are scoped to
the account and exact amount; September's repeated Sicoob payment is a regression
fixture. Counterparty identity is direction-aware: receiver on outgoing flows and payer
on incoming flows. Account-holder identity alone adds no points.

Different credit-card installment numbers, totals, card identities, or bill IDs
are hard conflicts whenever both identities are known. Known purchase timestamps
also conflict even without installment numbers. Such pairs are excluded
before scoring, even if the provider reference matches. Parse bank metadata first
and numbered description suffixes as fallback. The review cards explicitly show
installment number and total when available. Same-installment copies remain
eligible for review.

Likeness is a deterministic evidence score, not a calibrated probability. It uses
the existing colored percentage component. Exact values are an eligibility gate,
not a scoring factor. Side-by-side review shows payer and receiver names and
documents, description likeness, status, and local-calendar date difference.
Receiver-document conflicts cap the score and prevent weak description proposals.
These review-only candidates never automatically change accounting totals. The queue is bounded to
200 issues after scanning up to 2,000 recent candidate pairs; old pairs can still
be selected manually. Separate-pair decisions suppress future proposals.

Exact unambiguous `PENDING`/`POSTED` lifecycle copies are automatically resolved
at startup and sync, keeping `POSTED`, under the strict matching and backup rules
in `sync-openfinance.md`. They no longer need manual triage. Their ordinary pair
relationship remains visible from transaction details and can be undone. Existing
separate decisions are never overridden.

### Actionable upstream observations

Missing and inconclusive observation cards show the literal account name, stored
status, occurrence timestamp, source and account currencies, accounting amount,
installment/card identity and original purchase timestamp. They include last
recorded bank presence and last recorded check, with an explicit unknown state.
These are stored sync observations, not a fresh bank lookup from the web request.

Each observation includes candidates scoped to its exact account, source amount,
account-currency amount and source currency. Ordinary supporting evidence still
requires timestamps within three elapsed days and uses the existing comparison.
A PENDING/POSTED pair can cross booking dates only when both have complete,
identical card, installment number/total and valid original purchase
UTC ISO timestamp strings. Timestamp validation rejects permissive date parsing and
calendar overflow. Reconciliation parses installment numbers as positive safe
integers, including digit-only strings. It rejects fractional values and numeric
prefixes instead of truncating them or falling back to description suffixes. Known bill or purchase timestamp conflicts reject the pair.
There is no date-window relaxation for matching descriptions or provider references.
Separate decisions, confirmed excluded duplicates and manually excluded candidates
are not proposed. A manually excluded observed entry has no candidates.

One exact purchase/installment candidate is a possible replacement to review.
Multiple candidates or ordinary nearby similarities are ambiguous. No candidates
means keep and monitor, not proof the entry is absent or valid. Each candidate opens
the existing pair-review dialog, preserving explicit survivor choices, relationship
constraints and annotations. Transaction links open details in another tab.

Keep and monitor acknowledges only the current observation revision through the
existing dismissal endpoint. Its explanation states that accounting and annotations
are unchanged and an outcome transition resurfaces the notice. Candidate discovery
never excludes entries or expands automatic lifecycle reconciliation. Observation
selection is bounded to 200 entries ordered by check time and transaction ID.
Candidate SQL narrows historical rows by card/purchase identity before comparison,
checks at most 200 rows per observation and shows at most five candidates. A
truncated search is explicitly ambiguous, even if only one displayed match survives.

### Existing duplicate decisions

Reconciliation candidates exclude transactions already excluded by a confirmed
duplicate relationship. Manually soft-deleted transactions without such a
relationship remain eligible for review. For a triple, the unresolved active
transactions can still be proposed. The review dialog shows other existing
relationships and links to their transactions, and disables survivor choices
that would conflict with those decisions. Users must undo conflicting
relationships explicitly; the application never silently reassigns them.

The duplicate dialog shows each transaction's literal source-account display name
and account-ID/connector tooltip, effective category icon, and classified label
icons using the shared colored badges and path tooltips. Local annotation category
and subcategory are shown when present. Each side has an explicit transaction link
that opens in a new tab; related-relationship links also open in a new tab. Category
presentations follow the active UI locale.

The duplicate dialog shows local occurrence timestamps and the current count and
combined accounting amount for the two displayed entries. Each keep choice
explains that only its entry will count. Related exclusions remain unchanged;
conflicting choices explain why they are disabled. The separate-payment action
only undoes this pair's owned exclusion, never other decisions or manual deletions.
Same-local-day comparisons show elapsed hours, minutes, and seconds rather than
zero days. Calendar-day scoring is unchanged.

### Lifecycle and upstream observation dismissal

Lifecycle status-refreshed cards expose Dismiss. The request posts
`transactionId` and the exact `statusChangedAt` token to
`/api/transaction-reconciliation/dismiss`. A stale token receives HTTP 409.
Dismissal persists the matching event token in the upstream observation and
does not change transactions, financial decisions, annotations or duplicate
relationships. An unchanged sync does not revive the event. A later status
transition has a new token and resurfaces.

Missing and uncertain upstream cards also expose the localized Dismiss button.
Their request sends `transactionId` and the exact integer `observationRevision`
instead of `statusChangedAt`. Exactly one token is required. Acknowledgement is
independent of lifecycle status and financial records. Identical periodic
rechecks leave the revision unchanged. An outcome transition, including a
return to present followed by a new absence, advances it and resurfaces the
warning. Old revisions receive HTTP 409. Observations remain stored for audit.
Confirmed excluded duplicate entries do not add observation warning cards;
their evidence remains accessible through transaction detail.
