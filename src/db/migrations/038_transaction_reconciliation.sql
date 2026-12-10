CREATE TABLE transaction_upstream_observations (
  transaction_id TEXT PRIMARY KEY REFERENCES transactions(id),
  last_seen_at TEXT,
  last_checked_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('present', 'missing', 'uncertain')),
  previous_status TEXT,
  status_changed_at TEXT
);
CREATE TABLE transaction_duplicate_pairs (
  first_id TEXT NOT NULL REFERENCES transactions(id),
  second_id TEXT NOT NULL REFERENCES transactions(id),
  decision TEXT NOT NULL CHECK (decision IN ('duplicate', 'separate')),
  survivor_id TEXT REFERENCES transactions(id),
  owned_deleted_at TEXT,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (first_id, second_id),
  CHECK (first_id < second_id),
  CHECK ((decision = 'separate' AND survivor_id IS NULL) OR
    (decision = 'duplicate' AND survivor_id IN (first_id, second_id)))
);
CREATE INDEX transaction_duplicate_pairs_second ON transaction_duplicate_pairs(second_id);
CREATE INDEX transactions_duplicate_candidates ON transactions(account_id, amount_in_account_currency_cents, currency, occurred_at);
