# OpenFinance Sync

## Source of truth

`banco-mcp-openapi.json` is the Banco MCP REST contract source of truth for
sync.

Banco MCP enforces roughly 2 requests per second per workspace.

`OpenFinanceClient` shares a process-wide request queue across all client instances.
It spaces request starts by at least `OPENFINANCE_MIN_REQUEST_INTERVAL_MS`
(default 550 ms). Only issuance is paced; responses can remain in flight together.
This budget does not coordinate separate processes.

HTTP 408, HTTP 429, all HTTP 5xx responses (including non-JSON gateway errors), and
`ok: false` envelopes identifying a rate limit (including `upstream_rate_limit`)
are retried up to `OPENFINANCE_MAX_ATTEMPTS` total attempts (default 12). Other upstream envelopes fail immediately.
Delays prefer the `Retry-After` header (seconds or HTTP-date), then a finite,
nonnegative `error.retry_after_ms` body field, then a textual duration in seconds
such as “Tente de novo em ~5 s”, “em ~5s”, or “try again in 5 s”.
Otherwise, exponential backoff starts at 500 ms, doubling to a 60 s cap,
with jitter between 50% and 100% of that delay.
Past header dates are clamped to zero. Retries also pass through request pacing.
Exhausted HTTP failures retain their status-specific error hints; exhausted
`ok: false` envelopes retain the `upstream` error kind.

Each outbound request uses `AbortSignal.timeout`, starting after pacing and
covering response-body consumption. Timeouts and other network-level failures retry
with exponential backoff within the same attempt budget. Exhaustion retains the
`network` error kind, final cause, and existing DNS/TLS/proxy or timeout details.

| Environment variable | Default | Constraint |
| --- | --- | --- |
| `OPENFINANCE_MIN_REQUEST_INTERVAL_MS` | `550` | Finite nonnegative milliseconds; zero disables pacing |
| `OPENFINANCE_MAX_ATTEMPTS` | `12` | Finite integer >= 1, including the first attempt |
| `OPENFINANCE_REQUEST_TIMEOUT_MS` | `30000` | Finite positive milliseconds |

Invalid values use the defaults. Timeout durations round up to whole milliseconds
and cap at 2,147,483,647 ms, the runtime timer limit.

## Error reporting

`OpenFinanceClient` throws `OpenFinanceClientError` with a self-contained
multi-line message so CLI and web job UIs can show actionable detail without
inspecting nested fields.

Error kinds:

- `network` — `fetch` failed before an HTTP response (DNS, TLS, refused
  connection). Message includes the request URL, the `Error.cause` chain
  (for example `ECONNREFUSED` / `ENOTFOUND`), and hints to check
  `OPENFINANCE_BASE_URL` and connectivity to Banco MCP.
- `http` — non-2xx response. Message includes status, status text, truncated
  response body (JSON `message`/`error` preferred), and status-specific
  hints (auth key for 401/403, base URL for 404, rate limit, upstream 5xx).
- `upstream` — HTTP 200 with `ok: false` envelope. Message includes tool name
  and upstream error/result payload.
- `invalid_response` — non-JSON or non-object body.

Background jobs (`BackgroundJobManager`) format failures with
`formatUnknownError()` so bare `fetch failed` TypeErrors still expand their
cause chain into the SSE `error` event and job snapshot `error` field.

## String normalization

`readString` and `readFieldString` trim whitespace. Blank strings become
`null`.

This applies during sync and when parsing `raw_json`.

## Transaction merchant and description

Transaction sync resolves `merchant_name` and `description` through
`resolveTransactionMerchantAndDescription()`.

When `raw_json.merchant` is present, prefer:

1. `businessName`
2. `name`
3. a plain string value

That merchant value wins over counterparty heuristics unless it is just a copy
of the encoded raw description. Merchant enrichment never bypasses memo decoding.
Sicoob PIX uses the exact `|@` field boundary. Supported outbound headers are
`PIX EMITIDO OUTRA IF - Pagamento Pix`, `PIX EMITIDO OUTRA IF - Pix enviado`,
and `PIX EMITIDO OUTRA IF - MESMA TIT. - Pagamento Pix`. Supported inbound headers
are `PIX RECEBIDO - OUTRA IF - Recebimento Pix` and
`PIX RECEBIDO - OUTRA IF - Pix recebido`. Outbound fields may contain a document
alone or a name followed by a document; inbound fields may omit the name or
document. Formatted CPF and CNPJ, including masked digits and space-separated
CNPJ branch numbers, are identity fields, not memo text. Remaining fields join
without inserted whitespace because wrapping may split a word. Literal pipes
inside a memo remain intact. An empty memo retains the original description;
unrelated FAV transfer layouts are not decoded as PIX.

Transaction detail/list enrichment resolves text from raw payloads when reading,
so existing entries display the corrected memo without rewriting their stored
financial fields. Annotation notes retain display precedence. Existing stored
normalized fields refresh when their IDs are fetched by sync. Operators may use
the existing `maintain --force-upsert --no-precompute-assist` flow with a suitable
sync history window after reviewing its backup and normal sync side effects.
No automatic financial-data backfill is introduced by this parser change.

Otherwise, heuristics handle:

- PIX pipe formats for Sicoob.
- Itau QR/enviado prefixes.
- Credit-card installment suffix stripping from `creditCardMetadata`.
- Zero-padded installment segments such as `01/03`.

## Incremental sync

Transaction sync upserts every fetched ID, including known IDs, so lifecycle
changes such as `PENDING` to `POSTED` refresh bank-owned fields. Manual deletions
and annotations remain untouched. Investment-transaction sync still skips known IDs.

After successful transaction pagination and at web-server startup, exact lifecycle
pairs are reconciled automatically. `PENDING` is the unsettled version; `POSTED`
is the booked version and is kept. Eligibility requires a unique pair in the
same literal account with identical valid occurrence instant, nonblank exact
description, payment type, currency, original signed cents, and account-currency
signed cents. Midnight timestamps are eligible. Compare overlapping raw metadata
recursively and reject conflicts, including payer/receiver, card, bill, and
installment details. For installment purchases, automatic reconciliation requires
both sides to have valid matching installment number, total installments, and card
identity; conflicting bill IDs block it. Numbered description suffixes are a
fallback when bank installment fields are absent. Missing installment identity
blocks automation, rather than being treated as optional enrichment. Missing/null
non-installment enrichment is allowed. Top-level IDs, provider
references, lifecycle status, ordering, import timestamps, and already-normalized
amount/date fields do not block a match.

Count all matching core records before checking deletions or decisions. Ambiguous
groups, manually deleted entries, account aliases, invalid raw objects, and any
existing relationship involving either record are left for review. A full SQLite
backup is created before a file database is changed. The pending row is excluded
using the ordinary reversible duplicate-pair decision, without rewriting raw data
or annotations. Undo records a separate decision, preventing automatic reapplication.
Eligibility is rechecked under a batch-wide immediate write transaction before
any exclusions. Concurrent separate decisions cannot be overwritten; a failed
exclusion rolls back the whole batch. The rule and resolved IDs are logged. GET
reconciliation requests remain read-only.

Transaction sync consumes every reported page. Historical overdue pending entries
widen the normal overlap to their oldest date, at most once per seven days per
observed entry. Future schedules do not widen the query and remain importable.
The widened window never moves the existing cursor backward.

`transaction_upstream_observations` records presence and lifecycle changes.
Absence is only labeled missing after all reported pages and totals agree,
all rows were consumed, and no page reports provider degradation. Otherwise
absence is inconclusive. Errors and cancellation never finalize absence.
Neither outcome deletes transactions. Observations cover historical checked
windows up through the sync date, not future schedules.

The overlap comes from `sync.lookbackDays`, default 7.

Per-account and per-investment cursors are stored in `sync_cursors`.

Future-dated pending entries are stored, but never advance a cursor past the
sync time. If an older database already has a future cursor, the next
incremental sync caps it at the current time before applying the lookback.

Bypass incremental skips with:

- `sync --force-upsert`
- `sync --force`
- `sync.forceUpsert: true`
- the web Sync tab force-upsert checkbox

Force upsert re-upserts all rows, including categories.

### Completed CDB withdrawals

Only investments with subtype `CDB` and status `TOTAL_WITHDRAWAL` stop
fetching investment transactions after a successful terminal full-history scan.
Investment list metadata is still fetched and upserted on every sync.

The first terminal observation paginates the entire transaction history and
upserts every row, ignoring the overlap cutoff and known ids. This also applies
to legacy investments with an ordinary occurrence cursor. Older final movements
are retained and previously known movements receive their final provider values.

Completion is recorded in the existing `sync_cursors` table under the separate
resource `investment_transactions:total_withdrawal:<investment-id>`. Its
`cursor_value` and `updated_at` contain the successful sync timestamp, not an
occurrence date. The ordinary `investment_transactions:investment:<investment-id>`
cursor remains separate. No schema migration or history deletion is needed.

The completion marker is written only after pagination succeeds and cancellation
is checked, including for an empty history. Terminal scans require an array of results and
a nonnegative integer page count. Missing or invalid pagination metadata and
empty pages before the advertised last page fail the scan instead of recording
completion. Failed or cancelled scans leave no
marker and retry the full scan on the next run, refreshing any partially written
rows. Force upsert bypasses and invalidates an existing terminal marker before
fetching, so a failed forced refresh also retries on an ordinary run. Observing
any nonterminal status or non-CDB subtype invalidates the marker immediately,
allowing a later terminal transition to scan the full history again.

## Account visibility during sync

Per-account transaction fetches and credit-card bill fetches skip merged alias
accounts where `account_group_members.is_canonical = 0`.

Accounts, investments, and credit-card bills are always re-fetched for visible
accounts because balances and bill status change.

Transaction and investment upserts preserve their local soft-deletion metadata.
Sync can refresh provider-owned fields on a deleted row, but it does not clear
`deleted_at` or `delete_reason`.

## Account-currency amount

Transaction sync stores `amount_in_account_currency_cents`.

It comes from upstream `amountInAccountCurrency`, falling back to `amount` when
absent.

Charts, rollups, transfer detection, and sorts use the account-currency amount.

List and detail UI show original `amount`/`currency` plus the account amount
when they differ.

## Parsed detail columns

Sync upserts parsed detail columns from upstream `raw_json` into SQLite.

Investments include:

- status
- ISIN
- quantity
- unit/total/amount cents
- issuer
- issuer CNPJ
- rate
- rate type
- dates
- taxes

Loans include:

- name
- outstanding balance
- installments
- interest rate
- creditor

Accounts include:

- credit brand and level
- credit limits
- `balanceCloseDate`
- `balanceDueDate`
- bank transfer, branch, and account details

List and API layers read parsed columns first and fall back to parsing
`raw_json` until the next sync.

## Credit cards and bills

Credit-card bill sync normalizes `PAST_DUE_UNCONFIRMED` and `PAST_DUE_UNPAID`
to `PAID` when:

- `total_amount_cents <= 0`
- `due_date` is before the sync day in local time

Upstream `raw_json` is unchanged.

Pluggy documents optional credit-card transaction metadata:

- `creditCardMetadata.billId`
- `payeeMCC`
- `totalAmount`
- `purchaseDate`
- `feeType`
- `otherCreditsType`

Banco MCP `transactions/list` accepts `detail: "raw"` or `detail: "rich"`.
Sync requests `detail: "raw"` to get full merchant/CNPJ/CNAE and card metadata
when the institution provides them.

Use `sync --force-upsert` to backfill older rows.

CREDIT accounts from `accounts/list` may include:

- `creditData.balanceCloseDate`, stored as `credit_balance_close_date`
- `creditData.balanceDueDate`, stored as `credit_balance_due_date`

Bill membership persists in `credit_card_bill_transactions`.

Supported `source` values:

- `transaction_metadata`
- `inferred`
- `manual`

Sync links from `creditCardMetadata.billId` when present. Otherwise, it infers
statement windows from bill due dates and the `balanceCloseDate` day in
`src/db/credit-card-bill-links.ts`.

Manual bill override is allowed only when metadata has no `billId` and the
existing link is `inferred`.

The override route is:

- `POST /api/transactions/:id/bill-link`

See `credit-card-statement-correlation.md`.

## MCC names

ISO 18245 MCC names ship in `src/data/mcc-codes.json`.

`resolveMccName()` resolves labels.

Portuguese labels come from `src/data/mcc-codes.pt-overrides.json`, merged by
`scripts/import-mcc-codes.mjs`.

After bulk Portuguese edits, run:

- `scripts/fix-mcc-pt-overrides.mjs`

For an LLM fill of missing keys only, use:

- `scripts/translate-mcc-pt-overrides-once.mjs`

API/list enrichment exposes `payee_mcc_name`.

Merchant category strings win over MCC lookup.

## Category defaults

Open Finance category presentation defaults live in
`src/data/openfinance-category-defaults.json`.

They use:

- English `categories.name` keys.
- Material `Md...` icon ids.
- Hex colors.

After each category sync, `applyOpenFinanceCategoryDefaults()` upserts
non-manual `category_labels` rows from that file.

Manual edits through `label-category` or the web Categories tab set manual
flags and are not overwritten.

Display resolves icon and color by walking the category tree from child to
parent when a row omits either field.

## Category select ids

Hierarchical category select options may include `only:{id}` entries for
exact-match filtering in list views.

Strip that prefix with `resolveStoredCategorySelectId()` before persisting
overrides or annotations.

## Annotation embedding feature text

Annotation embeddings use `buildEmbeddingFeatureText()`.

The feature text is a compact semantic summary (no full raw JSON dump):

- Merchant, MCC, and payment type fields.
- Normalized peer documents (`cpf:…`, `cnpj:…`) for payer, receiver, and
  merchant.
- Amount sign and coarse amount bucket (not exact cents).
- Month and weekday (not exact clock time).
- Upstream category and parent category.
- Connection name and account type/subtype.

Searchable peer columns on `transactions`:

- `payer_document_key`
- `receiver_document_key`
- `merchant_document_key`

Keys are written on sync and backfilled on database open.

## Annotation assist cascade

Classify assist ranks labeled neighbors in this order:

1. Same **counterparty** document + same account (window ~3 years, small sample).
2. Same counterparty document on another account.
3. Merchant-name match on the same account.
4. Embedding cosine similarity on the same account (window ~180 days, fewer
   candidates than legacy).

All of payer, receiver, and merchant document keys are stored. Peer *candidate
recall* uses counterparty-side keys only (merchant + receiver on debits;
merchant + payer on credits) so the account-holder CPF does not flood the
neighbor limit. A peer *match* further requires that shared key to be a
counterparty signal for **both** sides.

It prompts the optional classifier with top-K example mappings when heuristics
do not produce a proposal.
