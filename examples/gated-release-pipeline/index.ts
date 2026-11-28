/**
 * Gated Release Pipeline ("Coding Factory").
 *
 * Separates deterministic state gates (Postgres locks, pinned spec hashes, halt switches)
 * from narrow LLM judgment (Spec Reviewer, PR Judge, After-Deploy Watch Judge) and an
 * on-demand Coder Agent working in ephemeral cloud machines.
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
const cfg = new pulumi.Config("factory");
const stackName = pulumi.getStack();
const tag = `coding-factory-${stackName}`;
const primaryModel = cfg.get("primaryModel") || "zo:google/gemini-4-neon";
const judgeModel = cfg.get("judgeModel") || "zo:openai/gpt-6-luna";

const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const docsPath = `/workspace/ReleasePipeline-${stackName}`;

// 1. Single Shared State Machine (Specs, Release Locks, Halt Switch, After-Deploy Checks)
const lifecycleDb = new ZoDatabase("change-lifecycle-db", {
  auth,
  displayName: `Change Lifecycle DB (${stackName})`,
  description: "Pinned specs, PR verdicts, serialized production release lock, and halt state.",
  schemaSql,
  tag,
});

const policyFolder = new ZoFolder("release-policy-folder", { auth, folderPath: docsPath });
const policyDoc = new ZoKnowledgeFile(
  "release-policy-doc",
  {
    auth,
    parentPath: docsPath,
    fileName: "RELEASE_POLICY.md",
    content: [
      "# Change & Release Gate Policy",
      "",
      "1. **Spec Pinning:** Every change starts with a human-approved, testable spec whose hash is locked in Postgres.",
      "2. **PR Compliance Gate:** A PR passes only if it implements the pinned spec without unapproved scope creep or unresolved security threads.",
      "3. **Single-File Release Line:** Commits ship one at a time. Any failed check flips the halt lock until a human clears it.",
      "4. **After-Deploy Watch:** Only speak up when a post-deploy check is new or worse than baseline.",
      "",
    ].join("\n"),
  },
  { dependsOn: [policyFolder] },
);

// 2. Typed Lifecycle Events & Service Account
const runtimeSa = new ZoServiceAccount("factory-runtime-sa", {
  auth,
  name: `release-factory-sa-${stackName}`,
  description: "Least-privilege principal driving change gate workflows.",
  tag,
});

const prOpenedEvent = new ZoEvent("pr-check-requested-event", {
  auth,
  name: `factory_${stackName.replace(/[^a-z0-9_]/gi, "_")}.pr_check_requested`,
  displayName: `PR Check Requested (${stackName})`,
  description: "Dispatched when a PR head changes and needs spec-compliance judging.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["change_id", "pr_number", "pr_head_sha", "pr_summary"],
    properties: {
      change_id: { type: "string", maxLength: 80 },
      pr_number: { type: "integer", minimum: 1 },
      pr_head_sha: { type: "string", maxLength: 64 },
      pr_summary: { type: "string", maxLength: 4000 },
    },
  },
  filterPaths: ["/change_id", "/pr_number"],
  tag,
});

// 3. Deterministic Zero-LLM Gate Store Function
const NULLABLE_STR = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_INT = { anyOf: [{ type: "integer" }, { type: "null" }] };
const NULLABLE_OBJ = {
  anyOf: [{ type: "object", additionalProperties: { "x-zo-json-value": true } }, { type: "null" }],
};

const gateStoreFn = new ZoFunction("release-gate-store-fn", {
  auth,
  displayName: `release-gate-store-${stackName}`,
  description: "Zero-LLM Postgres gate manager (spec pinning, halt locks, PR verdict persistence).",
  sourceFilePath: path.join(__dirname, "functions", "gate_store.py"),
  runtimeConfig: { database_id: lifecycleDb.databaseId },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["pin_spec", "prepare_pr_check", "record_pr_verdict", "halt_line", "clear_halt"] },
      change_id: NULLABLE_STR,
      title: NULLABLE_STR,
      approved_by: NULLABLE_STR,
      spec_markdown: NULLABLE_STR,
      pr_number: NULLABLE_INT,
      pr_head_sha: NULLABLE_STR,
      pr_summary: NULLABLE_STR,
      judge_reply: NULLABLE_OBJ,
      reason: NULLABLE_STR,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const gateStoreDbGrant = new ZoGrant("grant-gate-store-db", {
  auth,
  assigneeType: "function",
  assigneeId: gateStoreFn.functionId,
  scopeType: "database",
  scopeId: lifecycleDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

// 4. Specialized Agents (Strict Separation of Coder vs. Read-Only Judges)
const coderAgent = new ZoAgent("ephemeral-coder-agent", {
  auth,
  displayName: `Repository Coder (${stackName})`,
  description: "Works on one repository task per session inside an ephemeral cloud machine with short-lived credentials.",
  model: primaryModel,
  reasoning: "high",
  systemPrompt:
    "You are the shared Repository Coder. Implement the approved spec cleanly in an ephemeral machine, run tests, open a focused pull request, and shut down the machine when finished. Never store secrets in disk images.",
  contextFiles: [policyDoc.fileId],
  tag,
});

const prJudgeAgent = new ZoAgent("pr-compliance-judge-agent", {
  auth,
  displayName: `PR Compliance Judge (${stackName})`,
  description: "Read-only gate judge comparing PR diffs against the pinned human-approved spec.",
  model: judgeModel,
  reasoning: "medium",
  systemPrompt:
    "You are a strict read-only PR Compliance Judge. Verify the PR satisfies the pinned spec without unapproved changes or unresolved safety concerns. Return strict JSON.",
  contextFiles: [policyDoc.fileId],
  tag,
});

const watchJudgeAgent = new ZoAgent("after-deploy-watch-agent", {
  auth,
  displayName: `After-Deploy Watch Judge (${stackName})`,
  description: "Evaluates post-deploy health checks and alerts only on new or worsening regressions.",
  model: judgeModel,
  reasoning: "low",
  systemPrompt:
    "You are the After-Deploy Watch Judge. Compare current production telemetry against pre-deploy baseline. Stay silent unless a regression is new or clearly worse, in which case recommend halting the release line.",
  contextFiles: [policyDoc.fileId],
  tag,
});

// 5. Event-Driven PR Gate Workflow (auto-grants step targets!)
const prGateWorkflow = new ZoWorkflow(
  "pr-gate-workflow",
  {
    auth,
    displayName: `PR Compliance Gate (${stackName})`,
    description: "Loads pinned spec -> runs cold PR Judge -> records pass/block verdict in Postgres.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 300,
      inputs: { event: prOpenedEvent.handlerInputSchema },
      steps: [
        {
          id: "prepare",
          call: { function: gateStoreFn.functionId },
          contract_version: 1,
          input: {
            action: "prepare_pr_check",
            change_id: "$inputs.event.data.change_id",
            pr_number: "$inputs.event.data.pr_number",
            pr_head_sha: "$inputs.event.data.pr_head_sha",
            pr_summary: "$inputs.event.data.pr_summary",
          },
        },
        {
          id: "judge",
          call: { agent: prJudgeAgent.agentId, timeout_seconds: 120 },
          input: "$steps.prepare.output.judge_prompt",
          on_error: "continue",
        },
        {
          id: "record",
          call: { function: gateStoreFn.functionId },
          contract_version: 1,
          input: {
            action: "record_pr_verdict",
            change_id: "$inputs.event.data.change_id",
            pr_number: "$inputs.event.data.pr_number",
            pr_head_sha: "$inputs.event.data.pr_head_sha",
            judge_reply: { raw_text: "$steps.judge.output.reply" },
          },
        },
      ],
      output: "$steps.record.output",
    },
    tag,
  },
  { dependsOn: [gateStoreDbGrant] },
);

const saWfGrant = new ZoGrant("grant-sa-pr-gate-wf", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: prGateWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});

const saEventGrant = new ZoGrant("grant-sa-pr-event", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "event",
  scopeId: prOpenedEvent.eventId,
  policyIds: ["policy_zo_events_read"],
});

new ZoSubscription(
  "sub-pr-to-gate-workflow",
  {
    auth,
    displayName: `PR Check Requested -> Compliance Gate (${stackName})`,
    eventId: prOpenedEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: prGateWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saWfGrant, saEventGrant] },
);

// 6. Standing Schedules (After-Deploy Watch & Release Heartbeat — created paused until enabled)
const watchSchedule = new ZoSchedule("after-deploy-watch-schedule", {
  auth,
  displayName: `After-Deploy Watch Tick (${stackName})`,
  description: "Checks newly shipped releases every 5 minutes and halts the line on regressions.",
  rrule: "FREQ=MINUTELY;INTERVAL=5",
  lifecycle: "paused",
  data: { role: "after-deploy-watch" },
  tag,
});

void [coderAgent, watchJudgeAgent, watchSchedule];

export const databaseId = lifecycleDb.databaseId;
export const prCheckEventId = prOpenedEvent.eventId;
export const prCheckEventType = prOpenedEvent.eventType;
export const prGateWorkflowId = prGateWorkflow.workflowId;
export const coderAgentId = coderAgent.agentId;
export const prJudgeAgentId = prJudgeAgent.agentId;
export const watchJudgeAgentId = watchJudgeAgent.agentId;
