-- Autonomous Hutter Prize Discovery Engine — Postgres 18 State Spine
-- Idempotent DDL executed automatically by ZoDatabase (`zo.database.migrate`).

create table if not exists campaign_config (
  id text primary key default 'default',
  status text not null default 'harvesting', -- harvesting | active | verifying_prize | prize_threshold_met | paused_budget | paused_failure
  sota_record_bytes bigint not null default 100424672,  -- fx2-cmix-T (July 24, 2026); conspicuous non-halting beacon
  prize_target_bytes bigint not null default 99420425,  -- >=1% below SOTA; atomic fleet halt trigger
  sota_beaten_at timestamptz,
  best_sota_milestone_bytes bigint,
  max_cloud_cpu_workers integer not null default 4 check (max_cloud_cpu_workers between 0 and 20),
  max_cloud_gpus integer not null default 2 check (max_cloud_gpus between 0 and 8),
  min_exploration_ratio double precision not null default 0.2,
  spend_cap_usd double precision not null default 500.0,
  balance_floor_usd double precision not null default 25.0,
  max_consecutive_failures integer not null default 5,
  consecutive_failures integer not null default 0,
  rung1_calibration_json jsonb not null default '{}'::jsonb,
  base_cpu_snapshot_id text,
  base_gpu_snapshot_id text,
  cert_vault_folder_id text,                            -- populated by scripts/bootstrap.sh (protected folder)
  snapshot_packages_rev integer not null default 0,
  watchdog_schedule_id text,
  best_branch_id text,
  best_rung2_bytes bigint,
  certified_branch_id text,
  halt_reason text,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into campaign_config (id, status)
values ('default', 'harvesting')
on conflict (id) do nothing;

-- Auto-discovered zero-cost enrolled workstations + managed cloud compute nodes
create table if not exists compute_nodes (
  machine_id text primary key,
  display_name text not null,
  node_kind text not null,                 -- enrolled_local | cloud_managed
  billing_mode text not null,              -- zero_cost_saturation | metered_cloud
  connectivity text not null default 'online', -- online | offline | stopped
  cpu_cores integer not null default 1,
  ram_mb integer not null default 2048,
  disk_free_gb integer,
  gpu_model text,
  gpu_count integer not null default 0,
  geekbench5_single double precision,
  max_concurrent_jobs integer not null default 1,
  active_jobs integer not null default 0,
  shared_packages_rev integer not null default 0,
  work_root text not null default '/var/tmp/hutter-prize',
  last_probed_at timestamptz not null default now()
);

create table if not exists research_corpus (
  id text primary key,
  source_kind text not null,               -- rules | winner_repo | benchmark | paper | on_demand_pull
  source_url text not null,
  title text not null,
  requested_by_branch_id text,
  summary_file_id text,
  extracted_mechanisms jsonb not null default '[]'::jsonb,
  status text not null default 'queued',   -- queued | ingested | synthesized | failed
  updated_at timestamptz not null default now()
);

-- Dynamic research tracks owned by Research Director (soft heuristics, no rigid phase lock)
create table if not exists research_tracks (
  track_id text primary key,
  display_name text not null,
  thesis text not null,
  status text not null default 'active',   -- active | paused | retired | merged
  slot_share_hint double precision not null default 0.2,
  trials_run integer not null default 0,
  cloud_spend_usd double precision not null default 0.0,
  best_rung1_proj_bytes bigint,
  best_rung2_bytes bigint,
  best_runtime_hours double precision,
  stagnation_count integer not null default 0,
  updated_at timestamptz not null default now()
);

-- Multi-objective Pareto DAG nodes (size x runtime x RAM x weight-efficiency)
create table if not exists branches (
  branch_id text primary key,
  track_id text not null references research_tracks(track_id),
  branch_kind text not null default 'hypothesis', -- baseline | hypothesis | synthesis | fresh_eyes
  title text not null,
  hypothesis text not null,
  fresh_eyes boolean not null default false,
  status text not null default 'queued',   -- queued | designing | running_compute | pareto_frontier | parked | pruned | failed | sota_milestone | prize_candidate | prize_certified
  pareto_axes jsonb not null default '[]'::jsonb,
  requires_gpu boolean not null default false,
  gate_override jsonb,                     -- optional {skip_rung1: true, justification: "..."} audited by Meta-Critic
  best_rung_passed integer not null default -1, -- -1 none, 0=10MB, 1=100MB, 2=1GB, 3=cold_certified
  code_overhead_bytes bigint,
  rung0_bytes bigint,
  rung1_heldout_bpb double precision,
  rung1_proj_bytes bigint,
  rung2_total_bytes bigint,
  ram_peak_mb integer,
  disk_peak_mb integer,
  est_gb5_hours double precision,
  entropy_profile_file_id text,
  flamegraph_file_id text,
  artifact_file_id text,
  pruned_reason text,
  debrief text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_branches_status_track on branches (status, track_id, updated_at desc);

-- Many-to-many DAG lineage for multi-parent Synthesis / Crossover across orthogonal Pareto wins
create table if not exists branch_parents (
  child_branch_id text not null references branches(branch_id) on delete cascade,
  parent_branch_id text not null references branches(branch_id),
  contribution_role text not null,         -- base | speed_patch | preprocess_patch | neural_model | mixer_patch
  primary key (child_branch_id, parent_branch_id)
);

-- Reusable libraries, binaries, probes, and skills bubbled up by Builders for broad adoption
create table if not exists shared_packages (
  package_id text primary key,
  name text not null unique,
  package_kind text not null,              -- library | binary_tool | probe_script | dataset_shard | skill
  proposed_by_branch_id text references branches(branch_id),
  summary text not null,
  source_file_id text not null,
  install_cmd text,
  status text not null default 'proposed', -- proposed | promoted | rejected | deprecated
  adoption_count integer not null default 0,
  review_notes text,
  promoted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists micro_probes (
  probe_id text primary key,
  branch_id text references branches(branch_id),
  probe_kind text not null,                -- gpu_entropy | simd_kernel | preprocess_entropy | custom_tool
  package_id text references shared_packages(package_id),
  metrics_json jsonb not null default '{}'::jsonb,
  cloud_cost_usd double precision not null default 0.0,
  created_at timestamptz not null default now()
);

-- Decoupled zero-LLM background queue for enrolled-local + metered-cloud compute
create table if not exists compute_jobs (
  job_id text primary key,
  branch_id text not null references branches(branch_id),
  job_kind text not null,                  -- design_slot | micro_probe | gpu_train | rung0 | rung1 | rung2 | rung3_cold_cert
  status text not null default 'queued',   -- queued | running | checkpointed | succeeded | failed | cancelled
  attempts integer not null default 0,
  resume_count integer not null default 0,
  desired_profile text not null default 'cpu_rung1',
  placement_mode text not null default 'enrolled_preferred', -- enrolled_preferred | cloud_only
  active_profile text,
  machine_id text,
  local_pid integer,
  active_run_id text,
  manifest_file_id text,
  checkpoint_path text,
  lease_expires_at timestamptz,
  cloud_cost_usd double precision not null default 0.0,
  metrics_json jsonb,
  last_error text,
  updated_at timestamptz not null default now()
);

create index if not exists idx_compute_jobs_claim on compute_jobs (status, job_kind, updated_at asc);

create table if not exists meta_reviews (
  review_id text primary key,
  trials_analyzed integer not null,
  fresh_eyes_win_rate double precision,
  playbook_win_rate double precision,
  gate_bypass_hit_rate double precision,
  rung1_to_rung2_mae_bytes bigint,
  summary text not null,
  adjustments_json jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists sota_milestones (
  milestone_id text primary key,
  branch_id text not null references branches(branch_id),
  total_size_s bigint not null,
  bytes_below_sota bigint not null,
  bytes_to_prize_bar bigint not null,
  cold_verified boolean not null default false,
  vault_bundle_file_id text,
  alert_task_id text,
  recorded_at timestamptz not null default now()
);

create table if not exists certifications (
  cert_id text primary key,
  branch_id text not null references branches(branch_id),
  formula_mode text not null,              -- self_extracting | unified_bin | separate_bin
  comp_bytes bigint not null,
  decomp_bytes bigint not null,
  archive_bytes bigint not null,
  cli_flags_bytes integer not null default 0,
  total_size_s bigint not null,
  enwik9_exact_bytes bigint not null,
  enwik9_md5 text not null,
  enwik9_sha1 text not null,
  peak_ram_mb integer not null,
  peak_disk_mb integer not null,
  cpu_gb5_score double precision not null,
  elapsed_hours double precision not null,
  allowed_hours double precision not null,
  auditor_verdict text not null,           -- pass | fail_technical | fail_rules
  auditor_notes text,
  bundle_file_id text,
  certified_at timestamptz not null default now()
);
