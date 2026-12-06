-- Compartmentalized Fundraising & Board Database (`company-fundraising`)
-- Walled by Cedar `forbid` policy: accessible strictly to `grp-founders-raise` and workspace owners.
-- Receives ONLY aggregate KPI rollups via `snapshot_approved_kpis` — never raw customer PII.

CREATE TABLE IF NOT EXISTS kpi_snapshots (
  snapshot_id         TEXT PRIMARY KEY,
  source_run_id       TEXT UNIQUE NOT NULL,
  as_of_date          DATE NOT NULL,
  catalog_sha256      TEXT NOT NULL,
  metrics_json        JSONB NOT NULL,
  imported_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS investor_pipeline (
  investor_id         TEXT PRIMARY KEY,
  firm_name           TEXT NOT NULL,
  stage               TEXT NOT NULL CHECK (stage IN ('research', 'intro', 'partner_meeting', 'diligence', 'term_sheet', 'passed', 'closed')),
  credential_id       TEXT,
  access_expires_at   TIMESTAMPTZ,
  notes               TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS diligence_qa (
  qa_id               TEXT PRIMARY KEY,
  question            TEXT NOT NULL,
  draft_answer        TEXT NOT NULL,
  source_snapshot_id  TEXT REFERENCES kpi_snapshots(snapshot_id),
  status              TEXT NOT NULL CHECK (status IN ('draft', 'founder_approved', 'published')),
  approved_by         TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
