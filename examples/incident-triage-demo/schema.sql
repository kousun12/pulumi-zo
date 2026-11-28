-- Declarative Postgres 18 schema applied automatically by ZoDatabase (`zo.database.migrate`)

create table if not exists incidents (
  incident_id text primary key,
  service text not null,
  severity text not null,
  summary text not null,
  status text not null default 'received',
  root_cause text,
  recommended_actions jsonb not null default '[]'::jsonb,
  agent_reply text,
  agent_session_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists triage_audit (
  id bigserial primary key,
  incident_id text not null,
  stage text not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
