-- Compartmentalized Finance & Admin Database (`company-finance`)
-- Walled by Cedar `forbid` policy: accessible strictly to `grp-finance-admin` and workspace owners.

CREATE TABLE IF NOT EXISTS staged_invoices (
  invoice_id          TEXT PRIMARY KEY,
  vendor_name         TEXT NOT NULL,
  amount_usd          NUMERIC(12,2) NOT NULL CHECK (amount_usd >= 0),
  due_date            DATE,
  contract_match      TEXT NOT NULL CHECK (contract_match IN ('matched', 'variance', 'missing_contract')),
  variance_notes      TEXT,
  kb_source_path      TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('staged', 'approved_for_payment', 'paid_manual', 'disputed')),
  approval_task_id    TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cap_table_snapshots (
  snapshot_id         TEXT PRIMARY KEY,
  as_of_date          DATE NOT NULL,
  summary_json        JSONB NOT NULL,
  approved_by         TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
