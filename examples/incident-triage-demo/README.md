# Incident Triage Demo (`@zo/pulumi`)

A complete, live multi-agent incident triage application deployed declaratively onto a Zo workspace with `pulumi up`.

## What It Deploys

- **State Plane:** `ZoDatabase` (Postgres 18 + `schema.sql`), `ZoFolder`, `ZoKnowledgeFile` (`RUNBOOK.md`)
- **Event & Control Plane:** `ZoServiceAccount`, `ZoEvent`, `ZoSubscription`, `ZoWorkflow` (3-step pipeline), `ZoSchedule`, `ZoTask`
- **Compute & AI Plane:** `ZoFunction` (`store.py` invoke + `console.py` ASGI HTTP), `ZoAgent` (`Incident Triage Analyst` reading `RUNBOOK.md`)
- **Security & Presentation:** 5 least-privilege `ZoGrant` resources + live `ZoWebsite` (`/` + `/api/status` + `/healthz`)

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

## Common Commands

```bash
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi preview
pulumi up --yes
./scripts/demo.sh dispatch
./scripts/demo.sh status
./scripts/demo.sh drift
pulumi destroy --yes
```
