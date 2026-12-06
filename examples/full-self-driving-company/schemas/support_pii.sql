-- Compartmentalized Support PII Database (`company-support-pii`)
-- Walled by Cedar `forbid` policy: accessible strictly to `grp-support-ops` and workspace owners.

CREATE TABLE IF NOT EXISTS ticket_threads (
  ticket_id           TEXT PRIMARY KEY,
  external_ref        TEXT UNIQUE NOT NULL,
  channel             TEXT NOT NULL,
  customer_handle     TEXT NOT NULL,
  customer_email      TEXT,
  account_tier        TEXT NOT NULL DEFAULT 'unknown',
  subject             TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('open', 'replied', 'escalated', 'closed')),
  escalation_task_id  TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ticket_messages (
  message_id          TEXT PRIMARY KEY,
  ticket_id           TEXT NOT NULL REFERENCES ticket_threads(ticket_id),
  direction           TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound_agent', 'outbound_human', 'internal_note')),
  body_text           TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
