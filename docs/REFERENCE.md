# `@zo/pulumi` Technical Reference

This reference covers every Zo primitive wrapped by `@zo/pulumi`, how the provider communicates with Zo, and the platform concurrency/lifecycle semantics handled under the hood.

## Supported Resources & Components

| Resource | Pulumi Type | `create` | `diff` | `read` (`refresh`) | `update` | `delete` | Key Capabilities |
| --- | --- | :---: | :---: | :---: | :---: | :---: | --- |
| `ZoDatabase` | `zo:Database` | Yes | Yes | Yes | Yes | Yes | Polls `available` + runs idempotent `zo.database.migrate` on `schemaSql` changes |
| `ZoFolder` | `zo:Folder` | Yes | Yes | Yes | Replace | Yes | `zo.kb.list` refresh + purges trashed children before delete |
| `ZoKnowledgeFile` | `zo:KnowledgeFile` | Yes | Yes | Yes | Yes | Yes | Live text read on refresh; supports `preserveIfModified` & `purgeOnDelete` |
| `ZoServiceAccount` | `zo:ServiceAccount` | Yes | Yes | Yes | Replace | Yes | Least-privilege runtime identity for event & schedule subscriptions |
<<<<<<< Updated upstream
| `ZoGroup` | `zo:Group` | Yes | Yes | Yes | Yes | Yes | Workspace groups for department compartments and role scoping |
| `ZoGroupMember` | `zo:GroupMember` | Yes | Yes | Yes | Replace | Yes | Conflict-retried principal membership (`user`, `service_account`, `agent`, `function`, `workflow`, `machine`) |
| `ZoPolicy` | `zo:Policy` | Yes | Yes | Yes | Yes | Yes | Custom Cedar `permit` / `forbid` policies with `@id` templates and optional approval profiles |
| `ZoGrant` | `zo:Grant` | Yes | Yes | Yes | Yes | Yes | Full RBAC lifecycle (`zo.grant.update` / `revoke`), `boundaryPolicyIds`, machine assignees, connection/image scopes, and `acknowledgeBoundAccounts` |
=======
| `ZoGrant` | `zo:Grant` | Yes | Yes | Yes | Yes | Yes | Full RBAC lifecycle (`zo.grant.update` / `revoke`), workspace-default `scopeId`, `resolveWorkspaceId`, machine assignees, connection/image scopes, and `acknowledgeBoundAccounts` |
>>>>>>> Stashed changes
| `ZoEvent` | `zo:Event` | Yes | Yes | Yes | Yes | Yes | Typed CloudEvent schemas; auto-bumps `@vN` on retired-version 409 (`autoBumpVersion`) |
| `ZoSubscription` | `zo:Subscription` | Yes | Yes | Yes | Yes | Yes | Supports `exact_event`, `generic_envelope`, filters, `agentInstructions`, `agentSessionPolicy`, `SCHEDULE_DUE_EVENT_ID`, and `active`/`paused` lifecycle |
| `ZoSchedule` | `zo:Schedule` | Yes | Yes | Yes | Yes | Yes | In-place `rrule`, `data`, and `paused`/`active` lifecycle updates |
| `ZoFunction` | `zo:Function` | Yes | Yes | Yes | Yes | Yes | Deterministic ZIP SHA-256, `credentialSlots`; rebuilds only on code or `runtimeConfig` diff |
| `ZoAgent` | `zo:Agent` | Yes | Yes | Yes | Yes | Yes | Model, reasoning, `systemPrompt`, `contextFiles`, `skillFiles`, live drift refresh |
| `ZoWorkflow` | `zo:Workflow` | Yes | Yes | Yes | Yes | Yes | Auto-grants step target Functions/Agents before `publish` + `activate` (`autoGrantStepTargets`) |
| `ZoWebsite` | `zo:Website` | Yes | Yes | Yes | Yes | Yes | Function, zero-compute Knowledge (`kbPath`), and Machine routes + clean unpublish/delete |
| `ZoMachine` | `zo:Machine` | Yes | Yes | Yes | Yes | Yes | CPU/GPU cloud VMs with `visibility`, `init`, `command`, `credentials`, `outboundNetworkPolicies`, and `running`/`stopped` lifecycle |
| `ZoMachineImage` | `zo:MachineImage` | Yes | Yes | Yes | Yes | Yes | OCI registry imports (`adoptExisting`) and running-machine filesystem snapshots (`protected` default for snapshots) |
| `ZoConnection` | `zo:Connection` | Yes | Yes | Yes | Yes | Yes | Vault-sealed named secret values or published definitions (`protected` default; values marked Pulumi secret) |
| `ZoTask` | `zo:Task` | Yes | Yes | Yes | Yes | Yes | Tracked workspace tasks with status and body updates |
| `PersonalCoder` | `ComponentResource` | Yes | Yes | Yes | Yes | Yes | Protected-by-default cloneable serverless coder with workspace `View`-only metadata discovery, proxy-injected GitHub PAT, snapshot, and clones |
| `SlackAgentBridge` | `ComponentResource` | Yes | Yes | Yes | Yes | Yes | Reusable construct: signed Slack webhook + persistent thread session DB + async reply router |

## Authentication

`@zo/pulumi` uses [`zo-cloud/node`](https://www.npmjs.com/package/zo-cloud) and stores zero credentials in code or Pulumi state:

- **Local development:** Sign in once with `zo login --profile <name>` and configure `pulumi config set zo:profile <name>` (plus optional `zo:workspaceId`).
- **CI / automation:** Set `ZO_CLOUD_ACCESS_TOKEN` and `ZO_WORKSPACE_ID` in the environment.

## Zo Platform Lifecycle & Concurrency Notes

Running Pulumi's parallel graph engine against Zo surfaces several platform semantics that `@zo/pulumi` handles automatically:

- **Parallel create concurrency:** Pulumi creates independent DAG nodes simultaneously. `@zo/pulumi` wraps every API call in jittered exponential backoff for `authorization_changed`, `rate_limited`, `provider_failure`, and `5xx`, and applies tags *after* creation so parallel creates never race on first-time tag registration.
- **Workflow pre-publish grants:** `zo.workflow.publish` validates that the Workflow holds least-privilege `use` permissions on every step's Function and Agent *before* publication. `ZoWorkflow` defaults to `autoGrantStepTargets: true`, creating those grants before publishing and revoking them on teardown.
- **Permanently retired event types:** Deleting a Zo Event permanently retires `(publisher, name, version)`. `ZoEvent` defaults to `autoBumpVersion: true` so repeated `pulumi destroy` → `pulumi up` cycles smoothly advance `@v1 → @v2`.
- **Knowledge trash & empty folders:** Deleting a `ZoKnowledgeFile` soft-deletes it to Trash; `@zo/pulumi` purges the file using the returned revision and handles empty retained folders cleanly during nested teardown.
- **Stable IDs & protobuf safety:** Resource `diff()` methods declare `stables` for immutable IDs to avoid noisy cascading previews, and `stripUndefined()` removes explicit `undefined` keys before returning state to Pulumi's protobuf serializer.
