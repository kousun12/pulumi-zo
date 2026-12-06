-- Company Core Operational Spine (`company-core`)
-- Holds pace-layer numeric envelopes, pinned specs, code steps, cold reviews,
-- serialized release lock, post-deploy watches, incidents, anonymized signals,
-- semantic metric runs, growth draft staging, and the append-only authority proof log.

CREATE TABLE IF NOT EXISTS pace_config (
  id                    SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  max_coder_slots       SMALLINT NOT NULL DEFAULT 2 CHECK (max_coder_slots BETWEEN 1 AND 8),
  max_retries_per_step  SMALLINT NOT NULL DEFAULT 3 CHECK (max_retries_per_step BETWEEN 1 AND 5),
  after_deploy_minutes  INTEGER NOT NULL DEFAULT 15 CHECK (after_deploy_minutes BETWEEN 5 AND 1440),
  balance_floor_usd     NUMERIC(10,2) NOT NULL DEFAULT 25.00 CHECK (balance_floor_usd >= 5.00),
  monthly_cap_usd       NUMERIC(10,2) NOT NULL DEFAULT 75.00 CHECK (monthly_cap_usd BETWEEN 10.00 AND 25000.00),
  fast_lane_max_files   SMALLINT NOT NULL DEFAULT 4 CHECK (fast_lane_max_files BETWEEN 1 AND 10),
  fast_lane_max_loc     INTEGER NOT NULL DEFAULT 120 CHECK (fast_lane_max_loc BETWEEN 10 AND 400),
  updated_by            TEXT NOT NULL DEFAULT 'bootstrap',
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS department_budgets (
  tag               TEXT PRIMARY KEY,
  lane              TEXT NOT NULL,
  monthly_cap_usd   NUMERIC(10,2) NOT NULL CHECK (monthly_cap_usd >= 0),
  paused            BOOLEAN NOT NULL DEFAULT false,
  pause_reason      TEXT,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS change_specs (
  spec_id                 TEXT PRIMARY KEY,
  title                   TEXT NOT NULL,
  lane                    TEXT NOT NULL CHECK (lane IN ('standard', 'fast_lane', 'auto_fix')),
  status                  TEXT NOT NULL CHECK (status IN ('backlog', 'ready', 'in_progress', 'done', 'halted', 'superseded')),
  spec_markdown           TEXT NOT NULL,
  locked_sections_text    TEXT NOT NULL,
  body_sha256             TEXT NOT NULL,
  locked_sections_sha256  TEXT NOT NULL,
  approved_by             TEXT,
  approved_at             TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS change_steps (
  step_id             TEXT PRIMARY KEY,
  spec_id             TEXT NOT NULL REFERENCES change_specs(spec_id),
  step_order          INTEGER NOT NULL DEFAULT 1,
  status              TEXT NOT NULL CHECK (status IN (
                        'queued', 'claimed', 'in_review', 'ci_waiting', 'merge_ready',
                        'merged', 'watching', 'done', 'failed', 'escalated'
                      )),
  blocked_by_step_id  TEXT REFERENCES change_steps(step_id),
  assigned_slot       TEXT,
  branch_name         TEXT,
  pr_number           INTEGER,
  head_sha            TEXT,
  spec_hash_at_claim  TEXT NOT NULL,
  attempt_count       SMALLINT NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  verify_receipt      TEXT,
  lease_until         TIMESTAMPTZ,
  last_error          TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_change_steps_claim
  ON change_steps (status, lease_until, created_at)
  WHERE status IN ('queued', 'claimed');

CREATE TABLE IF NOT EXISTS pr_reviews (
  review_id               TEXT PRIMARY KEY,
  step_id                 TEXT NOT NULL REFERENCES change_steps(step_id),
  pr_number               INTEGER NOT NULL,
  head_sha                TEXT NOT NULL,
  manifest_sha256         TEXT NOT NULL,
  locked_sections_sha256  TEXT NOT NULL,
  reviewer_model_id       TEXT NOT NULL,
  verdict                 TEXT NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'unable_to_judge')),
  summary                 TEXT NOT NULL,
  findings_json           JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pr_reviews_step_head
  ON pr_reviews (step_id, head_sha, created_at DESC);

CREATE TABLE IF NOT EXISTS release_lock (
  id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  pipeline_paused     BOOLEAN NOT NULL DEFAULT false,
  halt_reason         TEXT,
  halted_at           TIMESTAMPTZ,
  halted_by           TEXT,
  active_release_id   TEXT,
  lease_until         TIMESTAMPTZ,
  last_deployed_sha   TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS releases (
  release_id          TEXT PRIMARY KEY,
  step_id             TEXT REFERENCES change_steps(step_id),
  commit_sha          TEXT NOT NULL,
  predecessor_sha     TEXT,
  status              TEXT NOT NULL CHECK (status IN ('migrating', 'deploying', 'watching', 'succeeded', 'failed', 'halted')),
  watch_started_at    TIMESTAMPTZ,
  watch_ends_at       TIMESTAMPTZ,
  watch_verdict       TEXT CHECK (watch_verdict IN ('clean', 'breached', 'inconclusive')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at         TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_releases_recent ON releases (created_at DESC, release_id);

CREATE TABLE IF NOT EXISTS incidents (
  incident_id         TEXT PRIMARY KEY,
  fingerprint         TEXT NOT NULL,
  release_id          TEXT REFERENCES releases(release_id),
  severity            TEXT NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  is_new_or_worse     BOOLEAN NOT NULL,
  summary             TEXT NOT NULL,
  evidence_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
  status              TEXT NOT NULL CHECK (status IN ('open', 'auto_fix_queued', 'escalated', 'resolved', 'dismissed')),
  linked_spec_id      TEXT REFERENCES change_specs(spec_id),
  escalation_task_id  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at         TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS feedback_signals (
  signal_id           TEXT PRIMARY KEY,
  source_kind         TEXT NOT NULL CHECK (source_kind IN ('ticket', 'forum', 'chat', 'nps')),
  source_hash         TEXT UNIQUE NOT NULL,
  account_tier        TEXT NOT NULL CHECK (account_tier IN ('free', 'pro', 'team', 'enterprise', 'unknown')),
  category            TEXT NOT NULL CHECK (category IN ('bug', 'feature', 'docs_gap', 'ux_friction', 'billing', 'praise')),
  area                TEXT NOT NULL,
  summary             TEXT NOT NULL,
  churn_risk          BOOLEAN NOT NULL DEFAULT false,
  reproducible        BOOLEAN NOT NULL DEFAULT false,
  triaged_at          TIMESTAMPTZ,
  routed_lane         TEXT CHECK (routed_lane IN ('fast_lane', 'roadmap_spec', 'docs_update', 'watch')),
  linked_task_id      TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS metrics_catalog_runs (
  run_id              TEXT PRIMARY KEY,
  catalog_sha256      TEXT NOT NULL,
  as_of_date          DATE NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('fresh', 'stale', 'anomaly', 'failed')),
  metrics_json        JSONB NOT NULL,
  freshness_checks    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS growth_drafts (
  draft_id            TEXT PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('changelog', 'blog', 'email', 'social', 'account_brief', 'outreach')),
  title               TEXT NOT NULL,
  body_markdown       TEXT NOT NULL,
  source_release_id   TEXT REFERENCES releases(release_id),
  draft_sha256        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('draft', 'awaiting_approval', 'approved', 'published', 'rejected')),
  approved_by         TEXT,
  approved_at         TIMESTAMPTZ,
  published_ref       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS authority_audit_log (
  probe_run_id        TEXT NOT NULL,
  probe_name          TEXT NOT NULL,
  caller_role         TEXT NOT NULL,
  target_resource     TEXT NOT NULL,
  attempted_action    TEXT NOT NULL,
  expected_outcome    TEXT NOT NULL CHECK (expected_outcome IN ('denied_403', 'allowed_200')),
  actual_outcome      TEXT NOT NULL,
  passed              BOOLEAN NOT NULL,
  http_status         INTEGER,
  error_code          TEXT,
  checked_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (probe_run_id, probe_name)
);

CREATE INDEX IF NOT EXISTS idx_authority_audit_recent ON authority_audit_log (checked_at DESC);

CREATE TABLE IF NOT EXISTS failure_streaks (
  lane                TEXT PRIMARY KEY,
  consecutive_fails   INTEGER NOT NULL DEFAULT 0,
  last_error_summary  TEXT,
  paused              BOOLEAN NOT NULL DEFAULT false,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO pace_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
INSERT INTO release_lock (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
INSERT INTO department_budgets (tag, lane, monthly_cap_usd) VALUES
  ('sdc-factory', 'factory', 35.00),
  ('sdc-support', 'support', 15.00),
  ('sdc-growth', 'growth', 10.00),
  ('sdc-fundraising', 'fundraising', 10.00),
  ('sdc-spine', 'spine', 5.00)
ON CONFLICT (tag) DO NOTHING;
INSERT INTO failure_streaks (lane) VALUES
  ('factory'), ('support'), ('growth'), ('fundraising'), ('spine')
ON CONFLICT (lane) DO NOTHING;
