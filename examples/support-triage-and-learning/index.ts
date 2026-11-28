/**
 * Customer Support Triage & Weekly Learning Loop.
 *
 * Balances fast AI resolution for routine questions with hard human-in-the-loop safety
 * for delicate conversations (creating a tracked Task with a draft reply instead of
 * auto-sending), plus a daily zero-LLM self-health check and weekly learning review.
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
  ZoWorkflow,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("support");
const stackName = pulumi.getStack();
const tag = `support-desk-${stackName}`;
const model = cfg.get("agentModel") || "zo:openai/gpt-6-luna";

const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const kbPath = `/workspace/SupportDesk-${stackName}`;

// 1. Support State Store & Living Support Playbook
const supportDb = new ZoDatabase("support-db", {
  auth,
  displayName: `Support Desk DB (${stackName})`,
  description: "Customer ticket ledger, escalated human drafts, weekly learnings, and job heartbeats.",
  schemaSql,
  tag,
});

const supportFolder = new ZoFolder("support-kb-folder", { auth, folderPath: kbPath });

const supportGuide = new ZoKnowledgeFile(
  "support-voice-and-rules",
  {
    auth,
    parentPath: kbPath,
    fileName: "VOICE_AND_RULES.md",
    content: [
      "# Support Voice & Escalation Rules",
      "",
      "- **Routine questions** (docs, setup, pricing FAQ): draft a clear, warm answer grounded in our verified knowledge base.",
      "- **Delicate threads** (billing disputes, angry customers, account access, possible outages): ALWAYS set `needs_human: true` so a teammate reviews the draft before anything is sent.",
      "- **Bugs & feature requests:** Collect exact repro facts first; never promise a release date.",
      "",
    ].join("\n"),
  },
  { dependsOn: [supportFolder] },
);

const learnedFactsFile = new ZoKnowledgeFile(
  "support-learned-facts",
  {
    auth,
    parentPath: kbPath,
    fileName: "LEARNED_FACTS.md",
    content: "# Weekly Verified Support Learnings\n\n_Updated every Monday after reviewing human-edited replies._\n",
    preserveIfModified: true,
  },
  { dependsOn: [supportFolder] },
);

// 2. Typed Ticket Intake Event & Least-Privilege Service Account
const runtimeSa = new ZoServiceAccount("support-runtime-sa", {
  auth,
  name: `support-desk-sa-${stackName}`,
  description: "Least-privilege runtime principal for support triage workflows and schedules.",
  tag,
});

const ticketArrivedEvent = new ZoEvent("support-ticket-arrived-event", {
  auth,
  name: `support_${stackName.replace(/[^a-z0-9_]/gi, "_")}.ticket_arrived`,
  displayName: `Support Ticket Arrived (${stackName})`,
  description: "Emitted when a customer email, Discord post, or Slack question enters the support desk.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["ticket_id", "channel", "customer_ref", "subject", "body"],
    properties: {
      ticket_id: { type: "string", maxLength: 80 },
      channel: { type: "string", enum: ["email", "discord", "slack"] },
      customer_ref: { type: "string", maxLength: 120 },
      subject: { type: "string", maxLength: 240 },
      body: { type: "string", maxLength: 4000 },
    },
  },
  filterPaths: ["/channel", "/ticket_id"],
  tag,
});

// 3. Deterministic Support Ops Function (Enforces Draft-Only Escalation & Creates Human Tasks)
const NULLABLE_STR = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_OBJ = {
  anyOf: [{ type: "object", additionalProperties: { "x-zo-json-value": true } }, { type: "null" }],
};

const supportOpsFn = new ZoFunction("support-ops-fn", {
  auth,
  displayName: `support-ops-${stackName}`,
  description: "Zero-LLM support ledger, draft task escalation router, and job health checker.",
  sourceFilePath: path.join(__dirname, "functions", "support_ops.py"),
  runtimeConfig: {
    workspace_id: supportDb.workspaceId,
    database_id: supportDb.databaseId,
  },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["ingest_ticket", "settle_triage", "health_check"] },
      ticket_id: NULLABLE_STR,
      channel: NULLABLE_STR,
      customer_ref: NULLABLE_STR,
      subject: NULLABLE_STR,
      body: NULLABLE_STR,
      agent_reply: NULLABLE_OBJ,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const opsDbGrant = new ZoGrant("grant-support-ops-db", {
  auth,
  assigneeType: "function",
  assigneeId: supportOpsFn.functionId,
  scopeType: "database",
  scopeId: supportDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const opsTasksGrant = new ZoGrant("grant-support-ops-tasks", {
  auth,
  assigneeType: "function",
  assigneeId: supportOpsFn.functionId,
  scopeType: "workspace",
  scopeId: supportDb.workspaceId,
  policyIds: ["policy_zo_tasks_create", "policy_zo_tasks_read"],
});

// 4. Two Focused Agents: Frontline Triage + Weekly Learning Reviewer
const triageAgent = new ZoAgent("support-triage-agent", {
  auth,
  displayName: `Support Triage Specialist (${stackName})`,
  description: "Drafts answers to routine customer questions and flags delicate threads for human review.",
  model,
  reasoning: "low",
  systemPrompt:
    "You are the Support Triage Specialist. Follow VOICE_AND_RULES.md and LEARNED_FACTS.md strictly. Never invent product facts; escalate any billing, outage, or sensitive request with a helpful draft reply.",
  contextFiles: [supportGuide.fileId, learnedFactsFile.fileId],
  tag,
});

const learningAgent = new ZoAgent("support-learning-curator-agent", {
  auth,
  displayName: `Support Learning Curator (${stackName})`,
  description: "Weekly reviewer that distills human-edited support replies into verified knowledge updates.",
  model,
  reasoning: "medium",
  systemPrompt:
    "You are the weekly Support Learning Curator. Compare AI draft replies against final human replies, extract recurring factual corrections, and append only verified, safe facts to LEARNED_FACTS.md.",
  contextFiles: [supportGuide.fileId, learnedFactsFile.fileId],
  tag,
});

// Only the Weekly Learning Curator can edit LEARNED_FACTS.md; Triage is strictly read-only
new ZoGrant("grant-triage-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "folder",
  scopeId: supportFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

new ZoGrant("grant-curator-facts-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: learningAgent.agentId,
  scopeType: "file",
  scopeId: learnedFactsFile.fileId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

// 5. Durable Triage Workflow + Event Subscription
const triageWorkflow = new ZoWorkflow(
  "support-triage-workflow",
  {
    auth,
    displayName: `Support Ticket Triage (${stackName})`,
    description: "Ingests ticket -> triages with Agent -> routes routine replies vs. human draft tasks.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 240,
      inputs: { event: ticketArrivedEvent.handlerInputSchema },
      steps: [
        {
          id: "ingest",
          call: { function: supportOpsFn.functionId },
          contract_version: 1,
          input: {
            action: "ingest_ticket",
            ticket_id: "$inputs.event.data.ticket_id",
            channel: "$inputs.event.data.channel",
            customer_ref: "$inputs.event.data.customer_ref",
            subject: "$inputs.event.data.subject",
            body: "$inputs.event.data.body",
          },
        },
        {
          id: "triage",
          call: { agent: triageAgent.agentId, timeout_seconds: 120 },
          input: "$steps.ingest.output.triage_prompt",
          on_error: "continue",
        },
        {
          id: "settle",
          call: { function: supportOpsFn.functionId },
          contract_version: 1,
          input: {
            action: "settle_triage",
            ticket_id: "$inputs.event.data.ticket_id",
            agent_reply: { raw_text: "$steps.triage.output.reply" },
          },
        },
      ],
      output: "$steps.settle.output",
    },
    tag,
  },
  { dependsOn: [opsDbGrant, opsTasksGrant] },
);

const saWfGrant = new ZoGrant("grant-sa-support-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: triageWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});

const saEvGrant = new ZoGrant("grant-sa-support-ev", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "event",
  scopeId: ticketArrivedEvent.eventId,
  policyIds: ["policy_zo_events_read"],
});

new ZoSubscription(
  "sub-ticket-to-triage",
  {
    auth,
    displayName: `Ticket Arrived -> Support Triage (${stackName})`,
    eventId: ticketArrivedEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: triageWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saWfGrant, saEvGrant] },
);

// 6. Multi-Cadence Schedules (Daily Health Check + Weekly Monday Learning Loop)
const dailyHealthSchedule = new ZoSchedule("support-daily-health-schedule", {
  auth,
  displayName: `Support Daily Health Check (${stackName})`,
  description: "Verifies every scheduled support job ran cleanly and flags silent failures.",
  rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=7",
  lifecycle: "paused",
  data: { role: "support-health-check" },
  tag,
});

const weeklyLearningSchedule = new ZoSchedule("support-weekly-learning-schedule", {
  auth,
  displayName: `Support Weekly Learning Review (${stackName})`,
  description: "Every Monday morning, compares AI drafts with human replies and updates verified facts.",
  rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=6;BYMINUTE=30",
  lifecycle: "paused",
  data: { role: "support-weekly-learning" },
  tag,
});

void [dailyHealthSchedule, weeklyLearningSchedule];

export const databaseId = supportDb.databaseId;
export const ticketEventId = ticketArrivedEvent.eventId;
export const ticketEventType = ticketArrivedEvent.eventType;
export const triageWorkflowId = triageWorkflow.workflowId;
export const triageAgentId = triageAgent.agentId;
export const learningAgentId = learningAgent.agentId;
