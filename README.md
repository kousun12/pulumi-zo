# `pulumi-zo` (`@zo/pulumi`)

Declarative **Pulumi TypeScript Infrastructure-as-Code provider** for the [Zo Platform](https://zo.computer) (`@zocomputer/system-api`), with a complete live end-to-end multi-agent demo stack.

Treat an entire multi-agent AI system—Postgres 18 state stores, Knowledge runbooks, typed CloudEvents, deterministic Python Functions, LLM Agents, least-privilege IAM Grants, durable Workflows, Event Subscriptions, Schedules, Tasks, Managed VMs, and live `zo.site` Websites—as **versioned, diffable, drift-detectable infrastructure**.

## Architecture

```
pulumi up / preview / refresh / destroy
                │
                ▼
         @zo/pulumi (packages/pulumi-zo)
  ┌────────────────────────────────────────────┐
  │  Typed Pulumi Dynamic Resources (14 types) │
  │  • Deterministic content-hashed ZIP builds │
  │  • Automatic concurrency/409 retry wrapper │
  │  • Auto-granting Workflow step targets     │
  │  • Full diff / read (refresh) / delete     │
  └─────────────────────┬──────────────────────┘
                        │  @zocomputer/system-api/node
                        │  (uses `zo login --profile` or ZO_CLOUD_ACCESS_TOKEN)
                        ▼
               Zo System API Workspace
  ┌──────────────────────────────────────────────────────────────────┐
  │  ZoDatabase (Postgres 18 + schema.sql) · ZoFolder · ZoKnowledge  │
  │  ZoEvent · ZoSubscription · ZoSchedule · ZoServiceAccount        │
  │  ZoFunction (invoke + ASGI HTTP) · ZoAgent · ZoGrant (RBAC)      │
  │  ZoWorkflow · ZoWebsite (zo.site) · ZoMachine · ZoTask           │
  └──────────────────────────────────────────────────────────────────┘
```

## Supported Zo Resources (`@zo/pulumi`)

| Resource | Pulumi Type | `create` | `diff` | `read` (`refresh`) | `update` | `delete` | Notes |
| --- | --- | :---: | :---: | :---: | :---: | :---: | --- |
| `ZoDatabase` | `zo:Database` | Yes | Yes | Yes | Yes | Yes | Polls `available` + idempotent `zo.database.migrate` on `schemaSql` diff |
| `ZoFolder` | `zo:Folder` | Yes | Yes | Yes | Replace | Yes | `zo.kb.list` refresh + purges trashed children before delete |
| `ZoKnowledgeFile` | `zo:KnowledgeFile` | Yes | Yes | Yes | Yes | Yes | Live text read on refresh; optional `preserveIfModified` & `purgeOnDelete` |
| `ZoServiceAccount` | `zo:ServiceAccount` | Yes | Yes | Yes | Replace | Yes | Least-privilege runtime principal for subscriptions |
| `ZoGrant` | `zo:Grant` | Yes | Yes | Yes | Yes | Yes | Full CRUD including `zo.grant.update` and `zo.grant.revoke` |
| `ZoEvent` | `zo:Event` | Yes | Yes | Yes | Yes | Yes | Auto-bumps `@vN` on retired-version 409 conflict (`autoBumpVersion`) |
| `ZoSubscription` | `zo:Subscription` | Yes | Yes | Yes | Yes | Yes | Supports `exact_event`, `generic_envelope`, filters, and `lifecycle` toggle |
| `ZoSchedule` | `zo:Schedule` | Yes | Yes | Yes | Yes | Yes | In-place `rrule` and `paused` / `active` lifecycle updates |
| `ZoFunction` | `zo:Function` | Yes | Yes | Yes | Yes | Yes | Deterministic ZIP SHA-256; rebuilds only on code or `runtimeConfig` change |
| `ZoAgent` | `zo:Agent` | Yes | Yes | Yes | Yes | Yes | Native model, reasoning, `systemPrompt`, `contextFiles`, drift-detectable |
| `ZoWorkflow` | `zo:Workflow` | Yes | Yes | Yes | Yes | Yes | Auto-grants step target Functions/Agents before `publish` + `activate` |
| `ZoWebsite` | `zo:Website` | Yes | Yes | Yes | Yes | Yes | Multi-route publish/update + unpublish/delete cleanup on destroy |
| `ZoMachine` | `zo:Machine` | Yes | Yes | Yes | Yes | Yes | CPU/GPU VMs with `desiredState: "running" | "stopped"` + `destroy` |
| `ZoTask` | `zo:Task` | Yes | Yes | Yes | Yes | Yes | Tracked workspace tasks with status updates |

## Quickstart

Prerequisites: Node.js `>= 22.23`, [Pulumi CLI](https://www.pulumi.com/docs/cli/) (`brew install pulumi`), and an authenticated [Zo CLI](https://zo.computer/docs/guide/cli) profile (`zo login --profile <name>`).

```bash
# 1. Install & build the provider package
npm install
npm run build
npm run typecheck

# 2. Configure the live multi-agent demo stack (local filesystem state, $0 backend)
cd examples/incident-triage-demo
export PULUMI_BACKEND_URL="file://$(pwd)/../../.pulumi-state"
export PULUMI_CONFIG_PASSPHRASE=""

pulumi stack select dev --create
pulumi config set zo:profile <your-zo-profile>
pulumi config set zo:workspaceId <your-workspace-id>

# 3. Preview & deploy all 19 Zo resources in dependency order
pulumi preview
pulumi up --yes
```

## Live End-to-End Demo (`examples/incident-triage-demo`)

The included demo provisions a working **Autonomous Incident Triage System** in ~19 declarative resources:

1. **`incident.reported` (`ZoEvent`)** receives a structured alert (`incident_id`, `service`, `severity`, `summary`).
2. **`ZoSubscription`** (running as least-privilege `ZoServiceAccount`) triggers **`ZoWorkflow`** (`incident-triage-pipeline`).
3. **Step 1 (`ingest`)** invokes Python 3.12 **`triage-store` (`ZoFunction`)** to record the incident in **`ZoDatabase` (Postgres 18)**.
4. **Step 2 (`analyze`)** invokes **`Incident Triage Analyst` (`ZoAgent`)**, grounded in **`RUNBOOK.md` (`ZoKnowledgeFile`)** via `contextFiles`.
5. **Step 3 (`persist`)** saves the structured root-cause hypothesis and 3 operator actions back to Postgres 18.
6. **`ZoWebsite`** serves a live read-only web console (`/` and `/api/status`) backed by ASGI Function **`triage-console`**.

Try the full lifecycle interactively with the helper script:

```bash
cd examples/incident-triage-demo
./scripts/demo.sh status      # Query live ZoWebsite /api/status
./scripts/demo.sh dispatch    # Fire a live SEV1 incident into the pipeline
./scripts/demo.sh drift       # Inject out-of-band Agent drift -> refresh -> heal
./scripts/demo.sh destroy     # Tear down all resources in reverse DAG order
```

## Engineering Notes (Zo Concurrency & Lifecycle Semantics)

Building and running this provider live uncovered several important Zo platform invariants that `@zo/pulumi` handles automatically:

- **Parallel create concurrency:** Unlike sequential scripts, Pulumi creates independent DAG nodes simultaneously. `@zo/pulumi` wraps every API call with jittered exponential backoff for `authorization_changed`, `rate_limited`, `provider_failure`, and `5xx`, and assigns tags *after* resource creation so concurrent creates never collide on first-time tag registration.
- **Workflow grant ordering:** `zo.workflow.publish` requires least-privilege `use` grants from the Workflow to every step's Function and Agent *before* publication. `ZoWorkflow` inspects `definition.steps` and manages those grants automatically before calling `publish` + `activate` (and revokes them on `delete`).
- **Retired event type names:** Zo permanently retires deleted `(publisher, name, version)` event types. `ZoEvent` defaults to `autoBumpVersion: true` so `pulumi destroy` followed by `pulumi up` smoothly advances `@v1 -> @v2` without manual renaming.
- **Knowledge trash & empty folders:** Deleting a `ZoKnowledgeFile` soft-deletes it into Trash; `@zo/pulumi` purges the file using the returned revision (and checks Trash in `ZoFolder.delete`) so teardowns stay clean.
- **Protobuf struct safety & stable IDs:** All `create`/`update`/`read` payloads strip explicit `undefined` keys before returning to Pulumi's protobuf serializer, and `diff()` declares `stables` for immutable resource IDs so in-place edits don't cause noisy cascading previews.

## License

MIT — see [LICENSE](LICENSE).
