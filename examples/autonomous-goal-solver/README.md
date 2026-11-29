# Autonomous Goal Solver

**Point one offline, self-healing multi-agent system at an open-ended hard problem—and let it plan, pick the right hardware, iterate against cold verification, and stop cleanly when it passes or hits a guard rail.**

Hard, open-ended goals—designing and rendering a technical package, extracting structured evidence from hundreds of filings, deriving a formal proof, or searching a space of candidate algorithms—break both rigid pipelines and single-session chat agents. Rigid pipelines force you to know every step and machine size ahead of time. A single chat agent loses focus over long runs, grades its own mistakes leniently, defends its first dead-end idea, and stops the moment your laptop goes to sleep.

This blueprint deploys one reusable, distributed solving engine backed by Postgres, adaptive cloud machines, and strict role boundaries. You give it a goal brief and checkable acceptance criteria; zero-LLM glue handles queuing, leases, hardware sizing, and spend cutoffs while separated agents handle planning, building, cold verification, recovery, and cross-goal learning.

## How It Works

```mermaid
flowchart LR
    A["Goal Lead<br/>(brief &amp; steering)"] --> B["Goal Planner<br/>(read-only; picks approach<br/>&amp; compute tier)"]
    PB["Living Playbook<br/>(distilled lessons)"] -. "reads" .-> B
    B --> C["Adaptive Compute<br/>(micro / standard /<br/>heavy CPU / GPU)"]
    DB["Postgres Spine<br/>(leases · locks ·<br/>stagnation)"] -. "coordinates" .-> C
    G["Cutoff &amp; Triage<br/>(credit guard ·<br/>auto-resize)"] -. "stops or<br/>resizes" .-> DB
    C --> D["Goal Builder<br/>(isolated machine)"]
    D --> E["Cold Verifier<br/>(read-only critic<br/>or formal checker)"]
    E -- "Passed" --> F["Accepted Output<br/>&amp; Live Review Site"]
    E -- "Gaps / Stalled" --> B
```

1. **Zero-token coordination.** A Postgres database owns the goal queue, atomic leases (`FOR UPDATE SKIP LOCKED`), stagnation counters, and `locked_decisions`. Healthy orchestration spends zero model tokens, and a 5-minute watchdog automatically pauses itself once active work drains.
2. **Adaptive compute before boot.** Before any VM starts, the read-only Goal Planner reads the brief and picks `micro`, `standard`, `heavy_cpu`, or `gpu`. The controller checks live GPU quota headroom, falls back to `heavy_cpu` if GPUs are full, reuses matching machines across rounds, and resizes automatically if Failure Triage detects an out-of-memory or timeout crash.
3. **Cold verification with do-not-regress locks.** The Cold Verifier never sees the Builder's chat history—it receives a fresh prompt pointing only to the brief, `locked_decisions`, and output folder. Passing requirements lock into Postgres so later rounds fix remaining defects without breaking earlier wins.
4. **Adaptive tenacity and fresh eyes.** If two consecutive rounds stall without improving the score, the workflow automatically routes back to the Planner in `fresh_eyes` mode—dropping dead-end rationale to reframe the approach from scratch.
5. **Bounded spend and live visibility.** A zero-LLM guard subscribed to workspace billing exhaustion pauses the watchdog and stops every worker machine immediately. Meanwhile, an authenticated Live Review Console displays live status, scores, compute tiers, and locked decisions straight from Postgres without waking a single VM.

## Three Ways to Adapt It

The same Postgres spine, adaptive compute layer, and guard rails work across three distinct problem shapes:

- **Iterative deliverable convergence (`iterative`):** Run sequential plan → build → cold-verify rounds until acceptance criteria pass, locking verified wins along the way.
- **Divide-and-conquer task graphs (`task_dag`):** Have the Planner split monolithic, multi-part briefs into child tasks linked with `zo.task.blocker.add`, each with its own compute tier, converging in an assembly and final verification pass.
- **Parallel hypothesis search (`parallel_search`):** Explore competing solution branches in parallel waves from a shared machine snapshot—ideal for math, optimization, or simulation work—swapping the LLM verifier for a deterministic proof assistant, compiler, or numerical simulator.

## What This Example Deploys

- **Postgres 18 State Spine** (`goals`, `attempts`, `locked_decisions`, `learnings`, `solver_control`).
- **Shared Knowledge Root** (`/workspace/GoalSolver-<stack>`) with a `PLAYBOOK.md` curated exclusively by the Consolidator and an operating guide.
- **Four Zero-LLM Functions:** `solver-controller` (queue, leases, adaptive compute, settlement), `solver-event-router`, `solver-guard` (billing circuit breaker), and `solver-review-console` (read-only live web UI).
- **Six Separated Agents:** read-only *Goal Planner*, *Goal Builder*, strictly read-only *Cold Verifier*, fast-model *Failure Triage*, *Playbook Consolidator* (sole writer to `PLAYBOOK.md`), and conversational *Goal Lead*.
- **Event-Driven Round Workflow** + **Event Subscriptions** (round dispatch, round settlement, watchdog ticks, billing cutoffs, and failed-run triage) + paused **Watchdog Schedule**.
- **Authenticated Live Review Website** (`ZoWebsite`) requiring workspace sign-in.

## Try It

State is stored locally in `../../.pulumi-state` automatically.

```bash
cd examples/autonomous-goal-solver
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>

# Optional: attach a pre-baked machine snapshot image ID for adaptive VM provisioning
# pulumi config set solver:snapshotImageId <machine-image-id>

# Optional: override models or concurrency
# pulumi config set solver:primaryModel zo:google/gemini-4-neon
# pulumi config set solver:verifierModel zo:openai/gpt-6-luna
# pulumi config set solver:maxParallel 3

pulumi preview
pulumi up
```

Once deployed, open `reviewConsoleUrl` in your browser, write a brief under `/workspace/GoalSolver-dev/Goals/<goal-id>/brief.md`, and submit it through `solver-controller` (`action: "submit_goal"`) or by messaging your `Goal Lead` Agent.
