# Incident Triage Console

**Turn a noisy production alert into a calm, runbook-backed diagnosis and live status page in under a minute—without waking someone up just to read the runbook.**

## Why You Should Care

When a production alert fires at 2 a.m., the first ten minutes are almost always spent looking up the same runbook, pulling basic context, and piecing together a first hypothesis. That work is urgent, repetitive, and easy to miss under pressure.

This stack catches incoming alerts automatically, checks your living runbook in Knowledge, produces a concise root-cause hypothesis with three ordered next steps, saves the entire audit trail in Postgres, and displays it on a live web console—all deployed and updated declaratively with `pulumi up`.

## How It Works

```mermaid
flowchart LR
    A["Production Alert Fires<br/>(incident.reported event)"] --> B["Record Alert<br/>(saves to Postgres)"]
    B --> C["Triage Analyst Agent<br/>(reads live RUNBOOK.md)"]
    C --> D["Save Diagnosis &amp;<br/>3 Ordered Actions"]
    D --> E["Live Incident Console<br/>(Web UI + /api/status JSON)"]
```

1. **An alert arrives.** Any monitoring system dispatches a typed `incident.reported` event.
2. **The alert is logged immediately.** A zero-LLM function persists the incident and audit timestamp in Postgres.
3. **An analyst checks your runbook.** The Triage Agent reads your attached `RUNBOOK.md` and drafts a concise root-cause hypothesis plus three concrete operator steps.
4. **Everyone sees the same picture.** The verdict is saved back to Postgres and appears immediately on the live web console.

## Stack Configuration Keys

| Key | Default | Description |
| --- | --- | --- |
| `zo:profile` | `$ZO_PROFILE` | Zo CLI auth profile name |
| `zo:workspaceId` | `$ZO_WORKSPACE_ID` | Target Zo workspace ID |
| `demo:bannerText` | `v1 — Provisioned declaratively via @zo/pulumi` | Live banner shown in the Website & `/healthz` |
| `demo:agentModel` | `zo:openai/gpt-6-luna` | Model powering `Incident Triage Analyst` |
| `demo:agentReasoning` | `low` | Reasoning level for the Triage Agent |
| `demo:scheduleLifecycle` | `paused` | Declarative schedule state (`paused` or `active`) |
| `demo:siteAccess` | `public` | Website access mode (`public` or `authenticated`) |
| `demo:runbookNote` | PgBouncer guidance | Custom operator rule injected into `RUNBOOK.md` |

## Try It

```bash
cd examples/incident-triage-demo
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi up --yes
./scripts/demo.sh dispatch
./scripts/demo.sh status
./scripts/demo.sh drift
pulumi destroy --yes
```
