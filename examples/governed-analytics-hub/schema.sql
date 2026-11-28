-- Daily KPI snapshots and data-quality check history for the Governed Analytics Hub

create table if not exists daily_metrics (
  metric_date date not null,
  metric_key text not null,
  metric_value numeric not null,
  definition_ref text not null,
  checked_at timestamptz not null default now(),
  primary key (metric_date, metric_key)
);

create table if not exists data_quality_runs (
  id bigserial primary key,
  check_name text not null,
  status text not null, -- ok | warning | drift
  summary text not null,
  ran_at timestamptz not null default now()
);

insert into daily_metrics (metric_date, metric_key, metric_value, definition_ref)
values
  (current_date, 'active_workspaces_7d', 142, 'DEFINITIONS.md#active-workspaces'),
  (current_date, 'net_mrr_usd', 48500, 'DEFINITIONS.md#net-mrr'),
  (current_date, 'median_response_ms', 210, 'DEFINITIONS.md#api-latency')
on conflict do nothing;
