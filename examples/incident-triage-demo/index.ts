/**
 * Live End-to-End Multi-Agent Incident Triage Stack on Zo via `@zo/pulumi`.
 *
 * Declaratively provisions 12 Zo platform primitives in dependency order:
 *   1. ZoDatabase       (Postgres 18 + idempotent schema.sql migration)
 *   2. ZoFolder         (/workspace/PulumiDemo)
 *   3. ZoKnowledgeFile  (RUNBOOK.md attached to the Triage Agent)
 *   4. ZoServiceAccount (least-privilege event execution identity)
 *   5. ZoEvent          (typed `incident.reported@v1` CloudEvent schema)
 *   6. ZoFunction x2    (Python 3.12 invoke store + ASGI HTTP live console)
 *   7. ZoAgent          (Incident Triage Analyst reading RUNBOOK.md)
 *   8. ZoGrant x4       (strict least-privilege IAM between Functions, Agent, SA, DB, KB, Workflow)
 *   9. ZoWorkflow       (Ingest -> Analyze with Agent -> Persist Verdict, auto-granting step targets)
 *  10. ZoSubscription   (pushes `incident.reported@v1` straight into the Workflow)
 *  11. ZoSchedule       (recurring heartbeat schedule with declarative paused/active lifecycle)
 *  12. ZoTask           (tracked workspace operations task)
 *  13. ZoWebsite        (live `zo.site` web console serving `/` and `/api/status`)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  GENERIC_OUTPUT_SCHEMA,
  ZoAgent,
  ZoDatabase,
  ZoEvent,
  ZoFolder,
  ZoFunction,
  ZoGrant,
  ZoKnowledgeFile,
  ZoSchedule,
  ZoServiceAccount,
  ZoSubscription,
  ZoTask,
  ZoWebsite,
  ZoWorkflow,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("demo");
const stackName = pulumi.getStack();

const tag = cfg.get("tag") || `pulumi-demo-${stackName}`;
const bannerText = cfg.get("bannerText") || "v1 — Provisioned declaratively via @zo/pulumi";
const agentModel = cfg.get("agentModel") || "zo:openai/gpt-6-luna";
const agentReasoning = cfg.get("agentReasoning") || "low";
const scheduleLifecycle = (cfg.get("scheduleLifecycle") || "paused") as "paused" | "active";
const siteAccess = (cfg.get("siteAccess") || "public") as "public" | "authenticated";
const siteSlug = cfg.get("siteSlug") || `pulumi-triage-${stackName}`;
const runbookNote =
  cfg.get("runbookNote") || "Always verify Postgres connection saturation before restarting API pods.";

const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const kbFolderPath = `/workspace/PulumiDemo-${stackName}`;

// ============================================================================
// 1. STATE PLANE (Postgres 18 + Knowledge Runbook)
// ============================================================================

const triageDb = new ZoDatabase("triage-db", {
  auth,
  displayName: `Pulumi Triage DB (${stackName})`,
  description: "Durable Postgres 18 state store for the @zo/pulumi Incident Triage demo.",
  schemaSql,
  tag,
});

const demoFolder = new ZoFolder("demo-kb-folder", {
  auth,
  folderPath: kbFolderPath,
});

const runbookFile = new ZoKnowledgeFile(
  "triage-runbook",
  {
    auth,
    parentPath: kbFolderPath,
    fileName: "RUNBOOK.md",
    content: [
      "# Production Incident Triage Runbook",
      "",
      "## Standard Playbooks",
      "- **payments-api / 502 or latency spikes**: Check PgBouncer pool saturation, verify Stripe webhook queue depth, and inspect recent deploys in the last 30 minutes.",
      "- **auth-gateway / 401 bursts**: Check JWKS key rotation cache TTL, verify Redis session cluster health, and compare clock skew across auth nodes.",
      "- **search-indexer / OOMKilled**: Check bulk ingest batch size, inspect heap limit vs. document payload spikes, and throttle backfill workers before scaling.",
      "",
      "## Operator Guidance",
      `- ${runbookNote}`,
      "",
    ].join("\n"),
  },
  { dependsOn: [demoFolder] },
);

// ============================================================================
// 2. IDENTITY & TYPED EVENT SCHEMA
// ============================================================================

const runtimeSa = new ZoServiceAccount("triage-runtime-sa", {
  auth,
  name: `pulumi-triage-sa-${stackName}`,
  description: "Least-privilege service account executing incident triage workflow subscriptions.",
  tag,
});

const incidentReportedEvent = new ZoEvent("incident-reported-event", {
  auth,
  name: `pulumi_demo_${stackName.replace(/[^a-z0-9_]/gi, "_")}.incident_reported`,
  displayName: `Incident Reported (${stackName})`,
  description: "Emitted when a production alert enters the autonomous triage pipeline.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["incident_id", "service", "severity", "summary"],
    properties: {
      incident_id: { type: "string", maxLength: 80 },
      service: { type: "string", maxLength: 100 },
      severity: { type: "string", enum: ["SEV1", "SEV2", "SEV3"] },
      summary: { type: "string", maxLength: 1000 },
    },
  },
  filterPaths: ["/incident_id", "/service", "/severity"],
  tag,
});

// ============================================================================
// 3. ZERO-LLM FUNCTIONS (Content-Hashed Deterministic Python 3.12 Builds)
// ============================================================================

const NULLABLE_STR = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_OBJ = {
  anyOf: [{ type: "object", additionalProperties: { "x-zo-json-value": true } }, { type: "null" }],
};

const storeFn = new ZoFunction("triage-store-fn", {
  auth,
  displayName: `pulumi-triage-store-${stackName}`,
  description: "Zero-LLM Postgres persistence helper for the incident triage pipeline.",
  sourceFilePath: path.join(__dirname, "functions", "store.py"),
  runtimeConfig: {
    database_id: triageDb.databaseId,
    runbook_path: runbookFile.filePath,
  },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["record_incident", "save_verdict", "list_incidents"] },
      incident_id: NULLABLE_STR,
      service: NULLABLE_STR,
      severity: NULLABLE_STR,
      summary: NULLABLE_STR,
      occurrence_id: NULLABLE_STR,
      agent_reply: NULLABLE_OBJ,
      agent_session_id: NULLABLE_STR,
      agent_error: NULLABLE_OBJ,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const consoleFn = new ZoFunction("triage-console-fn", {
  auth,
  displayName: `pulumi-triage-console-${stackName}`,
  description: "Read-only ASGI live incident console backed by Postgres 18.",
  sourceFilePath: path.join(__dirname, "functions", "console.py"),
  runtimeConfig: {
    database_id: triageDb.databaseId,
    stack_name: stackName,
    banner_text: bannerText,
    agent_model: agentModel,
    event_type: incidentReportedEvent.eventType,
  },
  timeoutSeconds: 30,
  invokeEnabled: false,
  httpEnabled: true,
  tag,
});

// ============================================================================
// 4. AI TRIAGE AGENT
// ============================================================================

const analystAgent = new ZoAgent("triage-analyst-agent", {
  auth,
  displayName: `Incident Triage Analyst (${stackName})`,
  description: "Read-only SRE triage analyst grounded in RUNBOOK.md.",
  model: agentModel,
  reasoning: agentReasoning,
  systemPrompt:
    "You are an expert SRE Incident Triage Analyst. Use the attached RUNBOOK.md to diagnose the reported incident quickly and accurately. Always respond with valid JSON containing keys 'root_cause' (string) and 'recommended_actions' (array of 3 concise operator steps).",
  contextFiles: [runbookFile.fileId],
  tag,
});

// ============================================================================
// 5. LEAST-PRIVILEGE GRANTS (Zero Wildcard Admin Access)
// ============================================================================

const storeDbGrant = new ZoGrant("grant-store-db-rw", {
  auth,
  assigneeType: "function",
  assigneeId: storeFn.functionId,
  scopeType: "database",
  scopeId: triageDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const consoleDbGrant = new ZoGrant("grant-console-db-ro", {
  auth,
  assigneeType: "function",
  assigneeId: consoleFn.functionId,
  scopeType: "database",
  scopeId: triageDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

const agentKbGrant = new ZoGrant("grant-agent-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: analystAgent.agentId,
  scopeType: "folder",
  scopeId: demoFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

// ============================================================================
// 6. DURABLE WORKFLOW + EVENT SUBSCRIPTION + SCHEDULE + TASK + WEBSITE
// ============================================================================

const triageWorkflow = new ZoWorkflow(
  "incident-triage-workflow",
  {
    auth,
    displayName: `Incident Triage Pipeline (${stackName})`,
    description: "Ingest -> AI Runbook Analysis -> Persist Structured Verdict.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 300,
      inputs: {
        event: incidentReportedEvent.handlerInputSchema,
      },
      steps: [
        {
          id: "ingest",
          call: { function: storeFn.functionId },
          contract_version: 1,
          input: {
            action: "record_incident",
            incident_id: "$inputs.event.data.incident_id",
            service: "$inputs.event.data.service",
            severity: "$inputs.event.data.severity",
            summary: "$inputs.event.data.summary",
            occurrence_id: "$inputs.event.id",
          },
          retry: { attempts: 2, backoff: { initial_seconds: 2, multiplier: 2, max_seconds: 10 } },
        },
        {
          id: "analyze",
          call: { agent: analystAgent.agentId, timeout_seconds: 120 },
          input: "$steps.ingest.output.agent_prompt",
          on_error: "continue",
        },
        {
          id: "persist",
          call: { function: storeFn.functionId },
          contract_version: 1,
          input: {
            action: "save_verdict",
            incident_id: "$inputs.event.data.incident_id",
            agent_reply: { raw_text: "$steps.analyze.output.reply" },
            agent_session_id: "$steps.analyze.output.session_id",
            agent_error: "$steps.analyze.error",
          },
          retry: { attempts: 2, backoff: { initial_seconds: 2, multiplier: 2, max_seconds: 10 } },
        },
      ],
      output: "$steps.persist.output",
    },
    tag,
  },
  { dependsOn: [storeDbGrant, agentKbGrant] },
);

const saWorkflowGrant = new ZoGrant("grant-sa-workflow", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: triageWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});

const saEventGrant = new ZoGrant("grant-sa-event-read", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "event",
  scopeId: incidentReportedEvent.eventId,
  policyIds: ["policy_zo_events_read"],
});

const incidentSub = new ZoSubscription(
  "sub-incident-to-workflow",
  {
    auth,
    displayName: `Incident Reported -> Triage Pipeline (${stackName})`,
    description: "Push-dispatches every incident.reported@v1 occurrence into the triage workflow.",
    eventId: incidentReportedEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: triageWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saWorkflowGrant, saEventGrant] },
);

const heartbeatSchedule = new ZoSchedule("triage-heartbeat-schedule", {
  auth,
  displayName: `Triage Heartbeat (${stackName})`,
  description: "Declarative recurring schedule demonstrating paused/active lifecycle toggling via Pulumi.",
  rrule: "FREQ=HOURLY;INTERVAL=1",
  lifecycle: scheduleLifecycle,
  data: { stack: stackName, role: "heartbeat" },
  tag,
});

const opsTask = new ZoTask("triage-ops-task", {
  auth,
  title: `Pulumi Stack Active: incident-triage-demo (${stackName})`,
  body: pulumi.interpolate`Declaratively managed by \`@zo/pulumi\`. Banner: ${bannerText}. Event type: \`${incidentReportedEvent.eventType}\`.`,
  status: "in_progress",
  tag,
});

const consoleSite = new ZoWebsite(
  "triage-console-site",
  {
    auth,
    slug: siteSlug,
    displayName: `Pulumi Incident Triage Console (${stackName})`,
    description: "Live read-only web console backed by Postgres 18 and managed by @zo/pulumi.",
    functionId: consoleFn.functionId,
    deploymentId: consoleFn.deploymentId,
    access: siteAccess,
    tag,
  },
  { dependsOn: [consoleDbGrant] },
);

// Keep subscription/schedule/task bindings explicitly referenced
void [incidentSub, heartbeatSchedule, opsTask];

// ============================================================================
// STACK OUTPUTS
// ============================================================================

export const workspaceId = triageDb.workspaceId;
export const databaseId = triageDb.databaseId;
export const runbookPath = runbookFile.filePath;
export const eventId = incidentReportedEvent.eventId;
export const eventType = incidentReportedEvent.eventType;
export const storeFunctionId = storeFn.functionId;
export const consoleFunctionId = consoleFn.functionId;
export const agentId = analystAgent.agentId;
export const workflowId = triageWorkflow.workflowId;
export const scheduleId = heartbeatSchedule.scheduleId;
export const taskId = opsTask.taskId;
export const websiteUrl = consoleSite.url;
export const apiStatusUrl = pulumi.interpolate`${consoleSite.url}api/status`;
