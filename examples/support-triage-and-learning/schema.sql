-- Customer support queue, human draft escalations, verified bug filings, and weekly learnings

create table if not exists support_tickets (
  ticket_id text primary key,
  channel text not null, -- email | discord | slack
  customer_ref text not null,
  subject text not null,
  body text not null,
  classification text, -- routine | delicate | bug | feature_request
  status text not null default 'new', -- new | answered | escalated_draft | bug_filed
  draft_reply text,
  human_task_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists support_learnings (
  id bigserial primary key,
  ticket_id text not null,
  lesson text not null,
  safe_to_apply boolean not null default false,
  applied_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists job_heartbeats (
  job_name text primary key,
  last_ok_at timestamptz not null default now(),
  last_status text not null default 'ok'
);
