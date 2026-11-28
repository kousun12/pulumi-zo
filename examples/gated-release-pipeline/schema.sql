-- Shared Postgres 18 state machine for the multi-gate change & release pipeline

create table if not exists change_specs (
  change_id text primary key,
  title text not null,
  approved_by text not null,
  spec_markdown text not null,
  spec_sha256 text not null,
  status text not null default 'approved', -- approved | pr_passed | released | halted
  pr_number integer,
  pr_head_sha text,
  judge_verdict jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists release_line (
  line_name text primary key default 'production',
  halted boolean not null default false,
  halt_reason text,
  active_change_id text,
  updated_at timestamptz not null default now()
);

insert into release_line (line_name, halted)
values ('production', false)
on conflict (line_name) do nothing;

create table if not exists deploy_checks (
  id bigserial primary key,
  change_id text not null,
  check_status text not null, -- healthy | regression
  summary text not null,
  created_at timestamptz not null default now()
);
