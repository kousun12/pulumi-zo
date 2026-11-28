# Governed Analytics Hub

**Make answering a business question as easy as asking a teammate—without agents inventing conflicting numbers or falling for hidden data traps.**

## Why You Should Care

Every team wants an AI analyst that can answer *"How did retention move this week?"* in seconds. In practice, pointing a generic agent straight at a raw database backfires: two people ask slightly different questions and get two incompatible revenue numbers because nobody agreed on whether to exclude test accounts, refunds, or internal traffic.

The Governed Analytics Hub solves this by separating **agreed definitions** from **ad-hoc answers**. Official metric definitions (and known data traps) live as human-reviewed Knowledge documents synced from Git, daily checks keep the numbers fresh, a strictly read-only Data Analyst Agent answers questions while citing exactly which definition it used, and a standing dashboard keeps the key metrics visible at a glance.

## How It Works

```mermaid
flowchart LR
    A["Agreed Metric Definitions<br/>(Human-reviewed in Git &amp;<br/>mirrored to Knowledge)"] --> C["Read-Only Data Analyst<br/>(Answers questions &amp; cites<br/>every number's source)"]
    B["Daily Data Run &amp;<br/>Monthly Cost/Drift Checks"] --> D[("Daily Metrics Store")]
    D --> C
    D --> E["Standing Analytics Dashboard<br/>(Live web view for the team)"]
    C --> F["Cited Answers in Chat / Slack"]
```

1. **Agree on the rules once.** Official definitions and edge-case traps live in versioned Knowledge (`DEFINITIONS.md`); changing a definition of record requires human review.
2. **Refresh and check on a clock.** Daily morning runs update the standing metrics and run freshness checks, while monthly schedules handle cost reports and schema-drift audits separately.
3. **Ask questions safely.** The Data Analyst Agent has *strictly read-only* database and Knowledge access and is instructed to cite the exact definition behind every number it quotes.
4. **Keep the big picture visible.** A standing read-only web dashboard shows the latest numbers alongside links to their definitions.

## What This Example Deploys

- **Postgres metrics store** (`daily_metrics`, `data_quality_runs`) seeded with starter KPIs.
- **Governed Knowledge folder** with `DEFINITIONS.md` + a `definitions_changed` **Event** for Git mirroring.
- **Daily Refresh** and **Monthly Cost/Drift Audit** schedules (created paused until enabled).
- **Read-only Data Analyst Agent** with `policy_zo_database_query` and `policy_zo_knowledge_read` only.
- **Live Analytics Dashboard Website** serving HTML + `/api/metrics`.

## Try It

```bash
cd examples/governed-analytics-hub
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up
```
