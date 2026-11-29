-- Autonomous Goal Solver — Postgres 18 State Spine
-- Durable queue, atomic leases, stagnation tracking, adaptive compute profiles,
-- verified locked_decisions, and cross-goal learnings.

create table if not exists solver_control (
  id integer primary key check (id = 1),
  state text not null default 'active', -- active | paused | stopped_by_guard
  reason text,
  updated_at timestamptz not null default now()
);

insert into solver_control (id, state, reason)
values (1, 'active', 'initialized')
on conflict (id) do nothing;

create table if not exists goals (
  goal_id text primary key,
  title text not null,
  brief_path text not null,
  mode text not null default 'iterative', -- iterative | task_dag | parallel_search
  status text not null default 'queued',  -- queued | running | passed | needs_human | paused
  round integer not null default 0,
  max_rounds integer not null default 6,
  stagnation_count integer not null default 0,
  desired_profile text,                   -- micro | standard | heavy_cpu | gpu
  active_profile text,
  machine_id text,
  machine_revision integer,
  best_score double precision not null default 0,
  best_attempt_id text,
  triage_hint text,
  lease_id text,
  lease_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_goals_status_updated on goals (status, updated_at);

create table if not exists attempts (
  attempt_id text primary key,
  goal_id text not null references goals(goal_id) on delete cascade,
  round integer not null,
  mode text not null default 'normal', -- normal | fresh_eyes
  compute_profile text,
  artifacts_path text not null,
  score double precision,
  passed boolean not null default false,
  verdict_json jsonb not null default '{}'::jsonb,
  debrief text,
  planner_session_id text,
  builder_session_id text,
  verifier_session_id text,
  created_at timestamptz not null default now()
);

create index if not exists idx_attempts_goal_round on attempts (goal_id, round desc);

create table if not exists locked_decisions (
  id bigserial primary key,
  goal_id text not null references goals(goal_id) on delete cascade,
  rule text not null,
  source text not null default 'verified_round', -- verified_round | human_review
  created_at timestamptz not null default now(),
  unique (goal_id, rule)
);

create table if not exists learnings (
  id bigserial primary key,
  goal_id text references goals(goal_id) on delete set null,
  category text not null default 'general',
  lesson text not null,
  promoted boolean not null default false,
  created_at timestamptz not null default now()
);
