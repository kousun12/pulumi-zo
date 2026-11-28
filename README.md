# `pulumi-zo` (`@zo/pulumi`)

Declarative **Pulumi TypeScript Infrastructure-as-Code provider** for the [Zo Platform](https://zo.computer) (`@zocomputer/system-api`), with a complete live end-to-end multi-agent demo stack.

Treat an entire multi-agent AI system—Postgres 18 state stores, Knowledge runbooks, typed CloudEvents, deterministic Python Functions, LLM Agents, least-privilege IAM Grants, durable Workflows, Event Subscriptions, Schedules, Tasks, Managed VMs, and live `zo.site` Websites—as **versioned, diffable, drift-detectable infrastructure**.

---

## What It Looks Like in Practice

### 1. Declare your entire multi-agent stack in TypeScript

Instead of clicking through UIs or maintaining fragile imperative setup scripts, you wire Postgres, Knowledge files, Agents, Functions, Workflows, Grants, Events, and a live Website together in one typed file ([examples/incident-triage-demo/index.ts](examples/incident-triage-demo/index.ts)):

```ts
import * as pulumi from "@pulumi/pulumi";
import {
  ZoAgent, ZoDatabase, ZoEvent, ZoFolder, ZoFunction, ZoGrant,
  ZoKnowledgeFile, ZoServiceAccount, ZoSubscription, ZoWebsite, ZoWorkflow, defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");

// 1. State plane: managed Postgres 18 (with schema.sql migration) + Knowledge Runbook
const db = new ZoDatabase("triage-db", { auth, displayName: "Pulumi Triage DB", schemaSql });
const folder = new ZoFolder("demo-kb-folder", { auth, folderPath: "/workspace/PulumiDemo" });
const runbook = new ZoKnowledgeFile("triage-runbook", {
  auth, parentPath: "/workspace/PulumiDemo", fileName: "RUNBOOK.md", content: runbookMarkdown,
}, { dependsOn: [folder] });

// 2. Typed event + Python 3.12 Functions (content-hashed ZIP builds) + LLM Agent
const incidentEvent = new ZoEvent("incident-reported-event", {
  auth, name: "incident_reported", displayName: "Incident Reported", payloadSchema,
});
const storeFn = new ZoFunction("triage-store-fn", {
  auth, displayName: "triage-store", sourceFilePath: "./functions/store.py",
  runtimeConfig: { database_id: db.databaseId, runbook_path: runbook.filePath },
  invokeEnabled: true,
});
const analyst = new ZoAgent("triage-analyst-agent", {
  auth, displayName: "Incident Triage Analyst",
  model: "zo:openai/gpt-6-luna", reasoning: "low",
  systemPrompt: "Diagnose the incident using RUNBOOK.md and return structured JSON.",
  contextFiles: [runbook.fileId],
});

// 3. Least-privilege Grants + Durable Workflow + Event Subscription + Live Website
new ZoGrant("grant-store-db", {
  auth, assigneeType: "function", assigneeId: storeFn.functionId,
  scopeType: "database", scopeId: db.databaseId, policyIds: ["policy_zo_database_execute"],
});
const pipeline = new ZoWorkflow("incident-triage-workflow", {
  auth, displayName: "Incident Triage Pipeline", autoGrantStepTargets: true,
  definition: { version: 1, inputs: { event: incidentEvent.handlerInputSchema }, steps: [/* ingest -> analyze -> persist */] },
});
new ZoSubscription("sub-incident-to-workflow", {
  auth, displayName: "Incident -> Pipeline", eventId: incidentEvent.eventId,
  handlerResourceType: "workflow", workflowId: pipeline.workflowId,
  inputContractKind: "exact_event", executionPrincipalId: runtimeSa.serviceAccountId,
});
const site = new ZoWebsite("triage-console-site", {
  auth, slug: "pulumi-triage-dev", displayName: "Incident Triage Console",
  functionId: consoleFn.functionId, deploymentId: consoleFn.deploymentId, access: "public",
});

export const websiteUrl = site.url;
export const eventType = incidentEvent.eventType;
```

### 2. Run `pulumi up` — materialize all 19 live Zo resources in dependency order

```text
$ pulumi up --yes

Updating (dev):

 +  pulumi:pulumi:Stack                      zo-incident-triage-demo-dev   created
 +  pulumi-nodejs:dynamic/zo:Folder          demo-kb-folder                created (1s)
 +  pulumi-nodejs:dynamic/zo:ServiceAccount  triage-runtime-sa             created (4s)
 +  pulumi-nodejs:dynamic/zo:Schedule        triage-heartbeat-schedule     created (5s)
 +  pulumi-nodejs:dynamic/zo:KnowledgeFile   triage-runbook                created (4s)
 +  pulumi-nodejs:dynamic/zo:Event           incident-reported-event       created (9s)
 +  pulumi-nodejs:dynamic/zo:Agent           triage-analyst-agent          created (9s)
 +  pulumi-nodejs:dynamic/zo:Database        triage-db                     created (12s)
 +  pulumi-nodejs:dynamic/zo:Task            triage-ops-task               created (3s)
 +  pulumi-nodejs:dynamic/zo:Grant           grant-sa-event-read           created (1s)
 +  pulumi-nodejs:dynamic/zo:Grant           grant-agent-kb-ro             created (4s)
 +  pulumi-nodejs:dynamic/zo:Function        triage-store-fn               created (3m10s)
 +  pulumi-nodejs:dynamic/zo:Grant           grant-store-db-rw             created (3s)
 +  pulumi-nodejs:dynamic/zo:Function        triage-console-fn             created (3m35s)
 +  pulumi-nodejs:dynamic/zo:Grant           grant-console-db-ro           created (3s)
 +  pulumi-nodejs:dynamic/zo:Website         triage-console-site           created (8s)
 +  pulumi-nodejs:dynamic/zo:Workflow        incident-triage-workflow      created (1m28s)
 +  pulumi-nodejs:dynamic/zo:Grant           grant-sa-workflow             created (3s)
 +  pulumi-nodejs:dynamic/zo:Subscription    sub-incident-to-workflow      created (5s)

Outputs:
    agentId          : "res_aNiiXuqo3anlFvsZ"
    apiStatusUrl     : "https://pulumi-triage-dev-myworkspace.zo.site/api/status"
    databaseId       : "res_T9977Z2aVCE2TNlT"
    eventId          : "res_dfjcn8E5sJy4KyN5"
    eventType        : "myworkspace.events.pulumi_demo_dev.incident_reported@v1"
    runbookPath      : "/workspace/PulumiDemo-dev/RUNBOOK.md"
    websiteUrl       : "https://pulumi-triage-dev-myworkspace.zo.site/"
    workflowId       : "res_LiLdhqHKAnrYJ0nN"

Resources:
    + 19 created
```

### 3. Trigger the live multi-agent pipeline and query the live Website

```text
$ ./scripts/demo.sh dispatch INC-2026-001 payments-api SEV1 \
    "Elevated 502 rate (18%) after deploy v4.12.0; Postgres active connections at 100/100."

{"occurrence_id":"evt_EwGGjgceE59f20R3","accepted":true}

$ ./scripts/demo.sh status
{
  "counts": { "total": 1, "triaged": 1, "analyzing": 0, "failed": 0 },
  "incidents": [{
    "incident_id": "INC-2026-001",
    "service": "payments-api",
    "severity": "SEV1",
    "status": "triaged",
    "root_cause": "PgBouncer/Postgres connection-pool saturation is the leading hypothesis: active connections are pegged at 100/100, consistent with the payments-api runbook...",
    "recommended_actions": [
      "Escalate the SEV1 to #payments-oncall within 5 minutes.",
      "Check PgBouncer pool saturation and wait state before restarting any pods.",
      "Inspect Stripe webhook queue depth and the v4.12.0 deploy; roll back if regression confirmed."
    ],
    "agent_session_id": "res_217Q5zCiIMWSxAZr"
  }]
}
```

### 4. Change config, detect live drift, and tear down cleanly

Editing a runbook rule, schedule state, and console banner only updates the affected resources—Postgres, Agents, Workflows, Events, and Grants stay untouched:

```text
$ pulumi config set demo:bannerText "v2 — Live Updated via Pulumi Diff"
$ pulumi config set demo:scheduleLifecycle "active"
$ pulumi up --yes

Updating (dev):
 ~  pulumi-nodejs:dynamic/zo:Task           triage-ops-task            updated (1s) [diff: ~body]
 ~  pulumi-nodejs:dynamic/zo:Schedule       triage-heartbeat-schedule  updated (3s) [diff: ~lifecycle]
 ~  pulumi-nodejs:dynamic/zo:KnowledgeFile  triage-runbook             updated (4s) [diff: ~content]
 ~  pulumi-nodejs:dynamic/zo:Function       triage-console-fn          updated (3m17s) [diff: ~runtimeConfig]
 ~  pulumi-nodejs:dynamic/zo:Website        triage-console-site        updated (5s) [diff: ~deploymentId]

Resources:
    ~ 5 updated
    14 unchanged
```

If someone manually edits an Agent out of band in the Zo UI or CLI, `pulumi refresh` catches the drift and `pulumi up` heals it right back to code:

```text
$ ./scripts/demo.sh drift
1) Injecting out-of-band drift on Agent res_aNiiXuqo3anlFvsZ...
2) Running pulumi refresh to detect live drift...
 ~  pulumi-nodejs:dynamic/zo:Agent  triage-analyst-agent  updated [diff: ~description]
3) Running pulumi up to heal drift back to TypeScript code...
 ~  pulumi-nodejs:dynamic/zo:Agent  triage-analyst-agent  updated (5s)
Resources: ~ 1 updated, 18 unchanged
```

And `pulumi destroy --yes` tears down all 19 resources cleanly in reverse dependency order (`Subscription -> Grants -> Workflow -> Website -> Agent -> Functions -> Knowledge -> Database -> ServiceAccount -> Event`).

---

## Subsystem Blueprints (`examples/`)

This repo includes **7 complete, ready-to-deploy multi-agent subsystems** spanning engineering, support, data, design, marketing, and internal operations. Every example has a plain-English README with a clear visual flow diagram and full TypeScript Pulumi code:

| Subsystem | Area | What It Gives You |
| --- | --- | --- |
| [`examples/incident-triage-demo`](examples/incident-triage-demo/README.md) | Reliability & Ops | Turns production alerts into runbook-grounded diagnoses persisted in Postgres and shown on a live web console (live-verified end to end). |
| [`examples/slack-agent-bridge`](examples/slack-agent-bridge/README.md) | Shared Plumbing | Uses the reusable `SlackAgentBridge` component to give any agent a signed Slack front door and persistent thread memory in 6 lines of code. |
| [`examples/living-workspace-atlas`](examples/living-workspace-atlas/README.md) | Shared Knowledge | A daily read-only Librarian Agent that keeps an operator-facing Workspace Atlas up to date on a zero-compute Knowledge Website. |
| [`examples/gated-release-pipeline`](examples/gated-release-pipeline/README.md) | Coding Factory | Pins human-approved specs, judges PRs cold against the spec, serializes releases behind a halt lock, and watches post-deploy health. |
| [`examples/support-triage-and-learning`](examples/support-triage-and-learning/README.md) | Customer Support | Answers routine questions, routes delicate threads into human review tasks with draft replies, and learns from human edits every Monday. |
| [`examples/governed-analytics-hub`](examples/governed-analytics-hub/README.md) | Analytics & Data | Pairs human-reviewed metric definitions with daily data checks, a strictly read-only Data Analyst Agent, and a live KPI dashboard. |
| [`examples/design-and-content-studio`](examples/design-and-content-studio/README.md) | Design & Marketing | Turns design asks into tracked tasks and live clickable HTML wireframes on a private review site, plus a brand-voice editor grounded in skills. |

---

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

## Installing `@zo/pulumi` in Another Pulumi Project

You can depend on `@zo/pulumi` directly from GitHub in any Pulumi TypeScript project's `package.json`:

```json
{
  "dependencies": {
    "@pulumi/pulumi": "^3.145.0",
    "@zo/pulumi": "github:kousun12/pulumi-zo"
  }
}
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
| `ZoFunction` | `zo:Function` | Yes | Yes | Yes | Yes | Yes | Deterministic ZIP SHA-256, `credentialSlots`; rebuilds only on code/config change |
| `ZoAgent` | `zo:Agent` | Yes | Yes | Yes | Yes | Yes | Native model, reasoning, `systemPrompt`, `contextFiles`, `skillFiles`, drift-detectable |
| `ZoWorkflow` | `zo:Workflow` | Yes | Yes | Yes | Yes | Yes | Auto-grants step target Functions/Agents before `publish` + `activate` |
| `ZoWebsite` | `zo:Website` | Yes | Yes | Yes | Yes | Yes | Function, zero-compute Knowledge (`kbPath`), and Machine routes + clean teardown |
| `ZoMachine` | `zo:Machine` | Yes | Yes | Yes | Yes | Yes | CPU/GPU VMs with `desiredState: "running" \| "stopped"` + `destroy` |
| `ZoTask` | `zo:Task` | Yes | Yes | Yes | Yes | Yes | Tracked workspace tasks with status updates |
| `SlackAgentBridge` | `ComponentResource` | Yes | Yes | Yes | Yes | Yes | Higher-level construct: signed Slack webhook + persistent thread DB + reply router |

## Quickstart (Run the Demo Yourself)

Prerequisites: Node.js `>= 22.23`, [Pulumi CLI](https://www.pulumi.com/docs/cli/) (`brew install pulumi`), and an authenticated [Zo CLI](https://zo.computer/docs/guide/cli) profile (`zo login --profile <name>`).

```bash
# 1. Install & build the provider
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

# 3. Preview, deploy, test, and tear down
pulumi preview
pulumi up --yes
./scripts/demo.sh dispatch
./scripts/demo.sh status
./scripts/demo.sh drift
pulumi destroy --yes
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
