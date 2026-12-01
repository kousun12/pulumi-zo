# Autonomous Hutter Prize Discovery Engine

**Stand up an autonomous, accretive, configurable-parallelism discovery engine targeting the [Hutter Prize](http://prize.hutter1.net/) (`enwik9`) 1% payout bar (`< 99,420,425` B) in one parallel `pulumi up` — instead of waiting for an agent to wire 95 Zo resources sequentially.**

This blueprint translates the full [Autonomous Hutter Prize Discovery Engine architecture](https://atlas-zo-company.zo.site/ext/hutter-prize-engine.html) into declarative `@zo/pulumi` TypeScript code. It pushes IaC as far as Zo's declarative model cleanly reaches, and draws an explicit boundary around the imperative and runtime steps that intentionally stay outside Pulumi.

## How It Works

```mermaid
flowchart LR
    HW["Enrolled Workstation<br/>(Threadripper / local GPU,<br/>$0 saturation-gated)"] -. "discovered first" .-> ORCH["Orchestrator &amp;<br/>Slot Dispatcher"]
    CL["Cloud Overflow<br/>(CPU / L4 / A100 / H100)<br/>+ Cutoff Guard"] -. "explicit caps" .-> ORCH
    ORCH --> DIR["Research Director<br/>(soft priors, dynamic tracks,<br/>evolving skills &amp; bypasses)"]
    DIR --> BLD["Compression Builders<br/>(5-20m design + micro-labs<br/>+ package bubbling)"]
    BLD --> LAD["Async Compute &amp; Ladder<br/>(mandatory Rung 0 -> default Rung 1<br/>-> full 1 GB Rung 2)"]
    LAD -- "< 100,424,672 B" --> SOTA["Conspicuous SOTA Beacon<br/>(banner + task + vault,<br/>keeps running)"]
    LAD -- "< 99,420,425 B" --> CERT["Clean-Cloud Cold Certifier<br/>(air-gapped 10 GB cgroup<br/>+ Rule Auditor)"]
    CERT -- "Verified" --> HALT["Atomic 1% Prize Halt<br/>(stops cloud VMs &amp; local PIDs)"]
    LAD -. "Pareto DAG" .-> META["Meta-Critic &amp; Playbook<br/>(audits fresh_eyes &amp; bypasses)"]
```

- **Two-tier goal:** Any full 1 GB `enwik9` run beating July 2026 SOTA (`100,424,672` B, `fx2-cmix-T`) immediately fires a conspicuous **SOTA Beacon** (`sota_milestones` table, `SOTA_MILESTONES.md`, persistent top-of-page dashboard banner, Workspace Task, and non-blocking background Rung 3 verification) **without stopping the fleet**. Only crossing the **1% prize bar (`< 99,420,425` B, unlocking >= €5,000)** freezes exploratory compute and triggers air-gapped Rung 3 certification + permanent fleet halt.
- **Zero-cost enrolled hardware first:** When deployed into a fresh workspace with a connected workstation (e.g., a 16-core Threadripper Pro), `sync_compute_inventory` auto-detects its cores, RAM, disk, and local GPUs and saturates it aggressively at `$0` Zo compute cost (gated only by ~15% local CPU/RAM headroom, with zero 24-hour runtime cap). Metered cloud VMs handle overflow parallelism, missing GPU tiers, and clean air-gapped Rung 3 certification.
- **Bitter-Lesson Director autonomy:** No rigid Explore/Scale/Sprint phase state machine and no complex hourly budget math. The `Research Director` sees exact progress to SOTA and the 1% prize bar, updates its own evolving heuristics in `DIRECTOR_NOTES.md`, authors new specialist skills on `Compression Builder` (`ignoreChanges: ["skillFiles"]`), promotes builder-nominated `shared_packages`, and can take logged `gate_override` break-outs past Rung 1 (audited later by `Meta-Critic`).

---

## What Pulumi Manages vs. What Cannot Be Expressed Declaratively

Understanding where IaC ends is essential so `pulumi up` never fights runtime autonomy or tries to fake imperative operations:

| Layer / Capability | Managed by Pulumi? | Why & How It's Handled |
| --- | :---: | --- |
| **Postgres 18 DB + 12-table DDL + config seed** | **Yes** (`ZoDatabase`) | Idempotent `schema.sql` migrated via `zo.database.migrate` on create & diff; non-destructive `where status = 'harvesting'` seed preserves live runtime state. |
| **Workspace Knowledge folders, living docs & starter skills** | **Yes** (`ZoFolder`, `ZoKnowledgeFile`) | `DIRECTOR_NOTES.md`, `PLAYBOOK.md`, `SOTA_MILESTONES.md`, and 4 starter skills all set `preserveIfModified: true` so later `pulumi up` runs never overwrite accretive agent learning. |
| **Base OCI image (`ubuntu:24.04`) & optional GitHub/HF secrets** | **Yes** (`ZoMachineImage`, `ZoConnection`) | Pre-imports the base Linux image (`adoptExisting: true`) and optionally seals `hutter:githubPat` / `hutter:hfToken` as protected Zo Connections. |
| **All 6 Python Functions, 7 Agents, 5 Workflows, 5 Events, 8 Subscriptions, Watchdog Schedule, Website & ~35 Least-Privilege Grants** | **Yes** | Built and wired in parallel DAG order in one `pulumi up`. Watchdog deploys `paused`; `builderAgent` uses `ignoreChanges: ["skillFiles"]` so Director-added skills survive future updates. |
| **Protected `hutter-cert-vault` folder under `private` home** | **No** *(provider gap)* | `ZoFolder` in `@zo/pulumi` currently accepts only `folderPath` (no `visibility: "protected"` or `parentHome: "private"`). Created in 10 lines by `scripts/bootstrap.sh` and locked strictly to `coldCertifierFunctionId`. |
| **Enrolled workstation enrollment, hardware probing & local staging** | **No** *(physical / imperative)* | Connecting a personal computer (`zo machine enroll` + approval) and staging 1 GB `enwik9`, stratified shards, and `fx2-cmix-T` onto its disk are imperative `zo.machine.exec` steps outside declarative resource CRUD. Handled by `sync_compute_inventory` + `scripts/bootstrap.sh`. |
| **Baking warm cloud snapshots (`enwik9-base`, `enwik9-gpu-train`)** | **No** *(multi-step VM script)* | While `ZoMachineImage` can snapshot an already-prepared `ZoMachine`, Pulumi cannot run an imperative multi-minute shell install (`clang`, `perf`, `enwik9`, `fx2-cmix-T`) inside a prep VM, snapshot it, and destroy the prep VM atomically. Run in Phase 0 and record snapshot IDs in `campaign_config`. |
| **Dynamic runtime state (new skills, promoted packages, Pareto DAG, live pauses)** | **No** *(intentionally runtime-owned)* | Agent-authored skills (`register_builder_skill`), builder-nominated packages (`shared_packages`), Postgres rows, and automatic `prize_threshold_met` / `cutoff-guard` pauses belong to the running system, not Pulumi state. |
| **Pre-flight verification drills & enabling autonomous ticks** | **No** *(imperative gate)* | Proving IAM vault denial, Rung-0 lossy rejection, Rung-3 RAM-cap enforcement, and simulated SOTA beacon / 1% prize halt drills must execute against live resources before flipping `hutter:watchdogActive=true`. |

---

## Try It (`pulumi preview` / `pulumi up`)

State is stored locally in `../../.pulumi-state` automatically.

```bash
# 1. From repo root (once)
npm install && npm run build

# 2. Configure a fresh stack
cd examples/hutter-prize-engine
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>

# Optional overrides (defaults: Gemini 4 Neon xhigh / GPT-6 Luna medium, 1% prize < 99,420,425 B)
# pulumi config set hutter:maxCloudCpuWorkers 4
# pulumi config set hutter:maxCloudGpus 2
# pulumi config set hutter:spendCapUsd 500
# pulumi config set hutter:deepModel zo:google/gemini-4-neon
# pulumi config set hutter:fastModel zo:openai/gpt-6-luna
# pulumi config set hutter:fastReasoning medium
# pulumi config set --secret hutter:githubPat ghp_...

# 3. Preview the full 95-resource dependency graph without touching Zo
pulumi preview

# 4. Deploy the declarative skeleton in parallel (watchdog stays paused)
pulumi up

# 5. Complete the imperative handoff (protected vault + enrolled discovery + Phase 0 harvest)
chmod +x scripts/bootstrap.sh
./scripts/bootstrap.sh --profile <your-zo-profile>

# 6. After staging enwik9/baseline & passing verification drills, enable the 5-minute watchdog
pulumi config set hutter:watchdogActive true
pulumi up
```
