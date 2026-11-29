/**
 * Autonomous Goal Solver — General-Purpose Offline Problem-Solving System.
 *
 * Points a self-driving, bounded loop of planners, right-sized worker machines,
 * cold independent verifiers, locked decisions, living playbook distillation,
 * failure triage, and automatic spend cutoffs at any open-ended goal with
 * checkable acceptance criteria.
 *
 * Supports three topologies on the same Postgres state spine:
 *   1. Iterative deliverable convergence (default)
 *   2. Divide-and-conquer task graphs (via zo.task.blocker.add)
 *   3. Parallel hypothesis search (math, algorithms, or simulation with formal verifiers)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  GENERIC_ENVELOPE_SCHEMA,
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
  ZoWebsite,
  ZoWorkflow,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("solver");
const stackName = pulumi.getStack();
const safeIdent = stackName.toLowerCase().replace(/[^a-z0-9_]/g, "_");
const safeSlug = stackName.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
const tag = `autonomous-goal-solver-${stackName}`;

const primaryModel = cfg.get("primaryModel") || "zo:google/gemini-4-neon";
const primaryReasoning = cfg.get("primaryReasoning") || "high";
const verifierModel = cfg.get("verifierModel") || primaryModel;
const verifierReasoning = cfg.get("verifierReasoning") || primaryReasoning;
const fastModel = cfg.get("fastModel") || "zo:openai/gpt-6-luna";
const fastReasoning = cfg.get("fastReasoning") || "low";
const snapshotImageId = cfg.get("snapshotImageId") || "";
const maxParallel = cfg.getNumber("maxParallel") ?? 3;
const defaultMaxRounds = cfg.getNumber("maxRounds") ?? 6;
const passThreshold = cfg.getNumber("passThreshold") ?? 85;

const kbRoot = `/workspace/GoalSolver-${stackName}`;
const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");

const NULLABLE_STR = { anyOf: [{ type: "string" }, { type: "null" }] };
const NULLABLE_INT = { anyOf: [{ type: "integer" }, { type: "null" }] };
const NULLABLE_OBJ = {
  anyOf: [{ type: "object", additionalProperties: { "x-zo-json-value": true } }, { type: "null" }],
};

// ============================================================================
// 1. STATE PLANE (Postgres 18 + Shared Knowledge Root + Living Playbook)
// ============================================================================

const stateDb = new ZoDatabase("goal-solver-db", {
  auth,
  displayName: `Autonomous Goal Solver DB (${stackName})`,
  description:
    "Durable state spine for goals, atomic leases, stagnation tracking, adaptive compute profiles, locked_decisions, and cross-goal learnings.",
  schemaSql,
  tag,
});

const rootFolder = new ZoFolder("solver-kb-root", { auth, folderPath: kbRoot });
const systemFolder = new ZoFolder(
  "solver-kb-system",
  { auth, folderPath: `${kbRoot}/System` },
  { dependsOn: [rootFolder] },
);
const goalsFolder = new ZoFolder(
  "solver-kb-goals",
  { auth, folderPath: `${kbRoot}/Goals` },
  { dependsOn: [rootFolder] },
);

const playbookDoc = new ZoKnowledgeFile(
  "solver-living-playbook",
  {
    auth,
    parentPath: `${kbRoot}/System`,
    fileName: "PLAYBOOK.md",
    content: [
      "# Living Playbook",
      "",
      "_Curated solely by the Playbook Consolidator Agent (<= 150 lines). Workers read this at the start of every round and never edit it directly._",
      "",
      "- Verify deliverables from disk or rendered proxies rather than relying on builder prose.",
      "- Preserve every rule in `locked_decisions` before changing anything else.",
      "- Right-size compute (`micro` / `standard` / `heavy_cpu` / `gpu`) after reading the brief.",
      "",
    ].join("\n"),
    preserveIfModified: true,
  },
  { dependsOn: [systemFolder] },
);

const solverGuideDoc = new ZoKnowledgeFile(
  "solver-operating-guide",
  {
    auth,
    parentPath: `${kbRoot}/System`,
    fileName: "SOLVER_GUIDE.md",
    content: [
      "# Autonomous Goal Solver — Operating Guide",
      "",
      "## Adaptive Compute Profiles",
      "- `micro` (1 vCPU, 2 GiB RAM): lightweight scripts, web apps, text/doc pipelines.",
      "- `standard` (4 vCPU, 8 GiB RAM): balanced CPU builds, Playwright checks, media pipelines.",
      "- `heavy_cpu` (8 vCPU, 16 GiB RAM): parallel corpus extraction, compilation, heavy B-Rep/simulation CPU.",
      "- `gpu` (4 vCPU, 16 GiB RAM + 1x L4): GPU rendering, ML inference, or accelerated simulations (auto-falls back to `heavy_cpu` if GPU quota is full).",
      "",
      "## Supported Topologies",
      "1. **Iterative (`iterative`):** Plan -> Right-size VM -> Build -> Cold Verify -> Lock Wins (`fresh_eyes` replan after 2 stagnant rounds).",
      "2. **Divide-and-Conquer (`task_dag`):** Decompose monolithic briefs into child tasks linked with `zo.task.blocker.add`, each with its own compute tier, converging in an assembly & verification pass.",
      "3. **Parallel Hypothesis Search (`parallel_search`):** Explore competing branches in parallel waves from a shared snapshot and swap the verifier for a formal proof checker, test suite, or numerical simulator.",
      "",
    ].join("\n"),
  },
  { dependsOn: [systemFolder] },
);

// ============================================================================
// 2. SERVICE ACCOUNT, TYPED LIFECYCLE EVENTS & SAFETY-NET WATCHDOG SCHEDULE
// ============================================================================

const runtimeSa = new ZoServiceAccount("solver-runtime-sa", {
  auth,
  name: `goal-solver-sa-${safeSlug}`,
  description: "Least-privilege service account driving event-triggered solver workflows and guards.",
  tag,
});

const roundRequestedEvent = new ZoEvent("solver-event-round-requested", {
  auth,
  name: `solver_${safeIdent}.round_requested`,
  displayName: `Goal Round Requested (${stackName})`,
  description: "Dispatched when a leased goal slot is ready to run an isolated solve round.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["goal_id", "round", "lease_id"],
    properties: {
      goal_id: { type: "string", maxLength: 80 },
      round: { type: "integer", minimum: 1 },
      lease_id: { type: "string", maxLength: 64 },
    },
  },
  filterPaths: ["/goal_id", "/round"],
  tag,
});

const roundSettledEvent = new ZoEvent("solver-event-round-settled", {
  auth,
  name: `solver_${safeIdent}.round_settled`,
  displayName: `Goal Round Settled (${stackName})`,
  description: "Dispatched when a round finishes so the controller immediately advances the next slot.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["goal_id", "round", "status", "score"],
    properties: {
      goal_id: { type: "string", maxLength: 80 },
      round: { type: "integer", minimum: 1 },
      status: { type: "string", maxLength: 32 },
      score: { type: "number" },
    },
  },
  filterPaths: ["/goal_id", "/status"],
  tag,
});

const milestoneEvent = new ZoEvent("solver-event-milestone", {
  auth,
  name: `solver_${safeIdent}.milestone_reached`,
  displayName: `Goal Milestone Reached (${stackName})`,
  description: "Dispatched when a goal passes verification or escalates for human review.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["goal_id", "milestone", "round", "score", "summary"],
    properties: {
      goal_id: { type: "string", maxLength: 80 },
      milestone: { type: "string", maxLength: 32 },
      round: { type: "integer", minimum: 1 },
      score: { type: "number" },
      summary: { type: "string", maxLength: 1000 },
    },
  },
  filterPaths: ["/goal_id", "/milestone"],
  tag,
});

const watchdogSchedule = new ZoSchedule("solver-watchdog-schedule", {
  auth,
  displayName: `Goal Solver Watchdog (${stackName})`,
  description: "Zero-LLM 5-minute safety net that reclaims expired leases and auto-pauses when idle.",
  rrule: "FREQ=MINUTELY;INTERVAL=5",
  lifecycle: "paused",
  data: { role: "goal-solver-watchdog", stack: stackName },
  tag,
});

// ============================================================================
// 3. ZERO-LLM CONTROL PLANE FUNCTIONS (CONTROLLER, ROUTER, GUARD, CONSOLE)
// ============================================================================

const controllerFn = new ZoFunction("solver-controller-fn", {
  auth,
  displayName: `solver-controller-${safeSlug}`,
  description:
    "Zero-LLM queue manager, adaptive compute provisioner, locked_decisions merger, and round settler.",
  sourceFilePath: path.join(__dirname, "functions", "controller.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    kb_root: kbRoot,
    round_requested_event_id: roundRequestedEvent.eventId,
    round_settled_event_id: roundSettledEvent.eventId,
    milestone_event_id: milestoneEvent.eventId,
    watchdog_schedule_id: watchdogSchedule.scheduleId,
    snapshot_image_id: snapshotImageId,
    max_parallel: maxParallel,
    default_max_rounds: defaultMaxRounds,
    pass_threshold: passThreshold,
  },
  inputSchema: {
    type: "object",
    required: ["action"],
    additionalProperties: false,
    properties: {
      action: {
        type: "string",
        enum: [
          "submit_goal",
          "reconcile_and_dispatch",
          "prepare_round",
          "provision_compute",
          "settle_round",
          "get_status",
        ],
      },
      goal_id: NULLABLE_STR,
      title: NULLABLE_STR,
      brief_path: NULLABLE_STR,
      mode: NULLABLE_STR,
      max_rounds: NULLABLE_INT,
      desired_profile: NULLABLE_STR,
      round: NULLABLE_INT,
      lease_id: NULLABLE_STR,
      attempt_id: NULLABLE_STR,
      compute_profile: NULLABLE_STR,
      artifacts_path: NULLABLE_STR,
      plan_reply: NULLABLE_OBJ,
      builder_reply: NULLABLE_OBJ,
      verdict_reply: NULLABLE_OBJ,
      planner_session_id: NULLABLE_STR,
      builder_session_id: NULLABLE_STR,
      verifier_session_id: NULLABLE_STR,
    },
  },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 180,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const routerFn = new ZoFunction("solver-event-router-fn", {
  auth,
  displayName: `solver-event-router-${safeSlug}`,
  description: "Zero-LLM generic_envelope router forwarding settled rounds & watchdog ticks to controller.",
  sourceFilePath: path.join(__dirname, "functions", "event_router.py"),
  runtimeConfig: { controller_function_id: controllerFn.functionId },
  inputSchema: GENERIC_ENVELOPE_SCHEMA,
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const guardFn = new ZoFunction("solver-guard-fn", {
  auth,
  displayName: `solver-guard-${safeSlug}`,
  description: "Zero-LLM Automatic Cutoff circuit breaker for billing exhaustion.",
  sourceFilePath: path.join(__dirname, "functions", "guard.py"),
  runtimeConfig: {
    workspace_id: stateDb.workspaceId,
    database_id: stateDb.databaseId,
    watchdog_schedule_id: watchdogSchedule.scheduleId,
  },
  inputSchema: GENERIC_ENVELOPE_SCHEMA,
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: true,
  httpEnabled: false,
  tag,
});

const reviewConsoleFn = new ZoFunction("solver-review-console-fn", {
  auth,
  displayName: `solver-review-console-${safeSlug}`,
  description: "Read-only authenticated Live Review Console backed by Postgres.",
  sourceFilePath: path.join(__dirname, "functions", "review_console.py"),
  runtimeConfig: {
    database_id: stateDb.databaseId,
    stack_name: stackName,
    primary_model: primaryModel,
    verifier_model: verifierModel,
    kb_root: kbRoot,
  },
  inputSchema: { type: "object", additionalProperties: false, properties: {} },
  outputSchema: GENERIC_OUTPUT_SCHEMA,
  timeoutSeconds: 60,
  invokeEnabled: false,
  httpEnabled: true,
  entrypoints: { http: { module: "main", callable: "app" } },
  tag,
});

// ============================================================================
// 4. EXECUTION PLANE AGENTS (6 SEPARATED LEAST-PRIVILEGE ROLES)
// ============================================================================

const plannerAgent = new ZoAgent("goal-planner-agent", {
  auth,
  displayName: `Goal Planner (${stackName})`,
  description: "Read-only strategist that picks approach, subtask decomposition, and adaptive compute tier.",
  model: primaryModel,
  reasoning: primaryReasoning,
  systemPrompt:
    "You are the read-only Goal Planner. Read the goal brief, locked_decisions, and PLAYBOOK.md before any machine boots. Pick the smallest fitting compute_profile (micro, standard, heavy_cpu, or gpu), propose a crisp execution strategy (or subtask DAG for monolithic goals), and when invoked in fresh_eyes mode discard prior dead ends and reframe the approach cleanly. Return strict JSON.",
  contextFiles: [playbookDoc.fileId, solverGuideDoc.fileId],
  tag,
});

const builderAgent = new ZoAgent("goal-builder-agent", {
  auth,
  displayName: `Goal Builder (${stackName})`,
  description: "Executes goals on right-sized worker machines while honoring locked decisions.",
  model: primaryModel,
  reasoning: primaryReasoning,
  systemPrompt:
    "You are the Goal Builder. Work cleanly inside the assigned managed machine and output folder, run long commands detached so exec calls never time out, preserve every rule in locked_decisions, generate objective verification artifacts or visual proxies, and return strict JSON listing outputs and a brief debrief.",
  contextFiles: [playbookDoc.fileId, solverGuideDoc.fileId],
  tag,
});

const verifierAgent = new ZoAgent("cold-verifier-agent", {
  auth,
  displayName: `Cold Verifier (${stackName})`,
  description: "Strictly read-only independent verifier with zero access to Builder chat history.",
  model: verifierModel,
  reasoning: verifierReasoning,
  systemPrompt:
    "You are the strictly read-only Cold Verifier. You never see Builder chat history. Grade deliverables directly against the goal brief and locked_decisions. Extract concrete locked_wins that passed and blocking_defects that remain. Never pass work with missing or unverified requirements. Return strict JSON.",
  contextFiles: [playbookDoc.fileId],
  tag,
});

const triageAgent = new ZoAgent("failure-triage-agent", {
  auth,
  displayName: `Failure Triage (${stackName})`,
  description: "Fast-model root-cause investigator that writes remediation hints or larger compute profiles.",
  model: fastModel,
  reasoning: fastReasoning,
  systemPrompt:
    "You are the Failure Triage Agent. When a solver workflow run fails, inspect workspace logs and recent Postgres state, diagnose root cause (such as OOM, timeout, or bad input), update goals.triage_hint and—if hardware was under-sized—bump goals.desired_profile to a larger tier so the next round recovers automatically.",
  contextFiles: [solverGuideDoc.fileId],
  tag,
});

const consolidatorAgent = new ZoAgent("playbook-consolidator-agent", {
  auth,
  displayName: `Playbook Consolidator (${stackName})`,
  description: "Sole writer to PLAYBOOK.md; distills verified debriefs and prunes stale advice.",
  model: fastModel,
  reasoning: fastReasoning,
  systemPrompt: `You maintain ${kbRoot}/System/PLAYBOOK.md. Distill unpromoted rows from Postgres learnings into concise, evidence-backed rules supported by concrete outcomes, prune advice contradicted by recent runs, keep the entire file under 150 lines, and mark distilled rows promoted=true.`,
  contextFiles: [playbookDoc.fileId],
  tag,
});

const leadAgent = new ZoAgent("goal-lead-agent", {
  auth,
  displayName: `Goal Lead (${stackName})`,
  description: "Conversational front door for submitting goals, steering priorities, and reporting milestones.",
  model: primaryModel,
  reasoning: primaryReasoning,
  systemPrompt: `You are the Goal Lead Agent. Help operators clarify goal briefs, submit work through solver-controller, check live status from Postgres, and summarize milestones clearly without running long polling loops in chat.`,
  contextFiles: [solverGuideDoc.fileId, playbookDoc.fileId],
  tag,
});

// ============================================================================
// 5. LEAST-PRIVILEGE GRANTS
// ============================================================================

const ctrlDbGrant = new ZoGrant("grant-ctrl-db", {
  auth,
  assigneeType: "function",
  assigneeId: controllerFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const ctrlComputeGrant = new ZoGrant("grant-ctrl-compute-and-events", {
  auth,
  assigneeType: "function",
  assigneeId: controllerFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: [
    "policy_zo_machines_create",
    "policy_zo_machines_full_access",
    "policy_zo_machine_images_read",
    "policy_zo_quota_read",
    "policy_zo_events_use",
  ],
});

const ctrlScheduleGrant = new ZoGrant("grant-ctrl-watchdog-schedule", {
  auth,
  assigneeType: "function",
  assigneeId: controllerFn.functionId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_full_access"],
});

const routerCtrlGrant = new ZoGrant("grant-router-ctrl", {
  auth,
  assigneeType: "function",
  assigneeId: routerFn.functionId,
  scopeType: "function",
  scopeId: controllerFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});

const guardDbGrant = new ZoGrant("grant-guard-db", {
  auth,
  assigneeType: "function",
  assigneeId: guardFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const guardStopGrant = new ZoGrant("grant-guard-stop-controls", {
  auth,
  assigneeType: "function",
  assigneeId: guardFn.functionId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_machines_full_access", "policy_zo_tasks_create"],
});

const guardScheduleGrant = new ZoGrant("grant-guard-watchdog-schedule", {
  auth,
  assigneeType: "function",
  assigneeId: guardFn.functionId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_full_access"],
});

const consoleDbGrant = new ZoGrant("grant-console-db-ro", {
  auth,
  assigneeType: "function",
  assigneeId: reviewConsoleFn.functionId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

// Strict role separation on Knowledge, Machines, and Postgres:
const plannerRoGrant = new ZoGrant("grant-planner-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: plannerAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

const verifierRoGrant = new ZoGrant("grant-verifier-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: verifierAgent.agentId,
  scopeType: "folder",
  scopeId: rootFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

const builderGoalsGrant = new ZoGrant("grant-builder-goals-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "folder",
  scopeId: goalsFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

const builderSystemRoGrant = new ZoGrant("grant-builder-system-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "folder",
  scopeId: systemFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

const builderMachineGrant = new ZoGrant("grant-builder-machines-use", {
  auth,
  assigneeType: "agent",
  assigneeId: builderAgent.agentId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_machines_read", "policy_zo_machines_use"],
});

const consolidatorPlaybookGrant = new ZoGrant("grant-consolidator-playbook-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: consolidatorAgent.agentId,
  scopeType: "file",
  scopeId: playbookDoc.fileId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

const consolidatorDbGrant = new ZoGrant("grant-consolidator-db", {
  auth,
  assigneeType: "agent",
  assigneeId: consolidatorAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const triageDbGrant = new ZoGrant("grant-triage-db", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_execute"],
});

const triageLogsGrant = new ZoGrant("grant-triage-logs", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_logs_access", "policy_zo_tasks_create"],
});

const leadCtrlGrant = new ZoGrant("grant-lead-controller", {
  auth,
  assigneeType: "agent",
  assigneeId: leadAgent.agentId,
  scopeType: "function",
  scopeId: controllerFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});

const leadDbRoGrant = new ZoGrant("grant-lead-db-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: leadAgent.agentId,
  scopeType: "database",
  scopeId: stateDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

// ============================================================================
// 6. EVENT-DRIVEN ROUND WORKFLOW & SUBSCRIPTIONS
// ============================================================================

const roundWorkflow = new ZoWorkflow(
  "goal-solve-round-workflow",
  {
    auth,
    displayName: `Autonomous Goal Round (${stackName})`,
    description:
      "Runs one isolated Prepare -> Plan (Round 1 / fresh_eyes) -> Adaptive Compute -> Build -> Cold Verify -> Settle round.",
    autoGrantStepTargets: true,
    definition: {
      version: 1,
      run_timeout_seconds: 3600,
      inputs: { event: roundRequestedEvent.handlerInputSchema },
      steps: [
        {
          id: "prepare",
          call: { function: controllerFn.functionId },
          contract_version: 1,
          input: {
            action: "prepare_round",
            goal_id: "$inputs.event.data.goal_id",
            round: "$inputs.event.data.round",
            lease_id: "$inputs.event.data.lease_id",
          },
          retry: { attempts: 3, backoff: { initial_seconds: 2, multiplier: 2, max_seconds: 15 } },
        },
        {
          id: "plan",
          when: { eq: ["$steps.prepare.output.needs_plan", true] },
          call: { agent: plannerAgent.agentId, timeout_seconds: 600 },
          input: "$steps.prepare.output.plan_prompt",
          on_error: "continue",
        },
        {
          id: "provision_compute",
          call: { function: controllerFn.functionId },
          contract_version: 1,
          input: {
            action: "provision_compute",
            goal_id: "$inputs.event.data.goal_id",
            round: "$inputs.event.data.round",
            artifacts_path: "$steps.prepare.output.artifacts_path",
            plan_reply: { raw_text: "$steps.plan.output.reply" },
          },
          retry: { attempts: 3, backoff: { initial_seconds: 3, multiplier: 2, max_seconds: 20 } },
        },
        {
          id: "build",
          call: { agent: builderAgent.agentId, timeout_seconds: 1800 },
          input: "$steps.provision_compute.output.build_prompt",
          on_error: "continue",
        },
        {
          id: "verify_cold",
          call: { agent: verifierAgent.agentId, timeout_seconds: 600 },
          input: "$steps.provision_compute.output.verify_prompt",
          on_error: "continue",
        },
        {
          id: "settle",
          call: { function: controllerFn.functionId },
          contract_version: 1,
          input: {
            action: "settle_round",
            goal_id: "$inputs.event.data.goal_id",
            attempt_id: "$steps.prepare.output.attempt_id",
            round: "$inputs.event.data.round",
            mode: "$steps.prepare.output.mode",
            compute_profile: "$steps.provision_compute.output.compute_profile",
            artifacts_path: "$steps.prepare.output.artifacts_path",
            planner_session_id: "$steps.plan.output.session_id",
            builder_session_id: "$steps.build.output.session_id",
            verifier_session_id: "$steps.verify_cold.output.session_id",
            builder_reply: { raw_text: "$steps.build.output.reply" },
            verdict_reply: { raw_text: "$steps.verify_cold.output.reply" },
          },
          retry: { attempts: 3, backoff: { initial_seconds: 2, multiplier: 2, max_seconds: 20 } },
        },
      ],
      output: "$steps.settle.output",
    },
    tag,
  },
  { dependsOn: [ctrlDbGrant, ctrlComputeGrant, ctrlScheduleGrant] },
);

// Service account & triage grants for event subscriptions
const saWorkflowGrant = new ZoGrant("grant-sa-round-workflow", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workflow",
  scopeId: roundWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read", "policy_zo_workflows_use"],
});

const saRouterGrant = new ZoGrant("grant-sa-router-fn", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "function",
  scopeId: routerFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});

const saGuardGrant = new ZoGrant("grant-sa-guard-fn", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "function",
  scopeId: guardFn.functionId,
  policyIds: ["policy_zo_functions_use"],
});

const saEventsAndBillingGrant = new ZoGrant("grant-sa-events-and-billing", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "workspace",
  scopeId: stateDb.workspaceId,
  policyIds: ["policy_zo_events_read", "policy_zo_billing_read"],
});

const saWatchdogGrant = new ZoGrant("grant-sa-watchdog-read", {
  auth,
  assigneeType: "service_account",
  assigneeId: runtimeSa.serviceAccountId,
  scopeType: "schedule",
  scopeId: watchdogSchedule.scheduleId,
  policyIds: ["policy_zo_schedules_read"],
});

const triageWorkflowReadGrant = new ZoGrant("grant-triage-workflow-read", {
  auth,
  assigneeType: "agent",
  assigneeId: triageAgent.agentId,
  scopeType: "workflow",
  scopeId: roundWorkflow.workflowId,
  policyIds: ["policy_zo_workflows_read"],
});

const roundRequestedSub = new ZoSubscription(
  "sub-round-requested-to-workflow",
  {
    auth,
    displayName: `Round Requested -> Autonomous Goal Round (${stackName})`,
    eventId: roundRequestedEvent.eventId,
    handlerResourceType: "workflow",
    workflowId: roundWorkflow.workflowId,
    handlerEntrypoint: "start",
    inputContractVersion: 1,
    inputContractKind: "exact_event",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saWorkflowGrant, saEventsAndBillingGrant] },
);

const roundSettledSub = new ZoSubscription(
  "sub-round-settled-to-router",
  {
    auth,
    displayName: `Round Settled -> Event Router (${stackName})`,
    eventId: roundSettledEvent.eventId,
    handlerResourceType: "function",
    handlerResourceId: routerFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saRouterGrant, routerCtrlGrant, saEventsAndBillingGrant] },
);

const watchdogTickSub = new ZoSubscription(
  "sub-watchdog-due-to-router",
  {
    auth,
    displayName: `Watchdog Tick -> Event Router (${stackName})`,
    eventId: "event_zo_schedule_due_v1",
    filter: { op: "eq", path: "/data/role", value: "goal-solver-watchdog" },
    handlerResourceType: "function",
    handlerResourceId: routerFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saRouterGrant, saWatchdogGrant, saEventsAndBillingGrant] },
);

const creditExhaustedSub = new ZoSubscription(
  "sub-credit-exhausted-to-guard",
  {
    auth,
    displayName: `Billing Credit Exhausted -> Automatic Cutoff (${stackName})`,
    eventId: "event_zo_billing_credit_exhausted_v1",
    handlerResourceType: "function",
    handlerResourceId: guardFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saGuardGrant, guardDbGrant, guardStopGrant, guardScheduleGrant, saEventsAndBillingGrant] },
);

const creditLowSub = new ZoSubscription(
  "sub-credit-low-to-guard",
  {
    auth,
    displayName: `Billing Credit Low -> Log Notice (${stackName})`,
    eventId: "event_zo_billing_credit_low_v1",
    handlerResourceType: "function",
    handlerResourceId: guardFn.functionId,
    handlerEntrypoint: "invoke",
    inputContractVersion: 1,
    inputContractKind: "generic_envelope",
    executionPrincipalId: runtimeSa.serviceAccountId,
    tag,
  },
  { dependsOn: [saGuardGrant, saEventsAndBillingGrant] },
);

const workflowFailureSub = new ZoSubscription(
  "sub-workflow-failure-to-triage",
  {
    auth,
    displayName: `Failed Solver Round -> Failure Triage (${stackName})`,
    eventId: "event_zo_workflow_run_finished_v1",
    filter: {
      op: "all",
      filters: [
        { op: "eq", path: "/data/workflow_id", value: roundWorkflow.workflowId },
        { op: "in", path: "/data/state", values: ["failed", "unknown"] },
      ],
    },
    handlerResourceType: "agent",
    agentId: triageAgent.agentId,
    agentSessionPolicy: "new",
    tag,
  },
  { dependsOn: [triageWorkflowReadGrant, triageDbGrant, triageLogsGrant] },
);

// ============================================================================
// 7. AUTHENTICATED LIVE REVIEW CONSOLE WEBSITE
// ============================================================================

const reviewWebsite = new ZoWebsite(
  "solver-review-site",
  {
    auth,
    slug: `goal-solver-${safeSlug}`,
    displayName: `Autonomous Goal Solver (${stackName})`,
    description: "Authenticated zero-compute Live Review Console backed by Postgres.",
    functionId: reviewConsoleFn.functionId,
    deploymentId: reviewConsoleFn.deploymentId,
    access: "authenticated",
    tag,
  },
  { dependsOn: [consoleDbGrant] },
);

void [
  plannerRoGrant,
  verifierRoGrant,
  builderGoalsGrant,
  builderSystemRoGrant,
  builderMachineGrant,
  consolidatorPlaybookGrant,
  consolidatorDbGrant,
  leadCtrlGrant,
  leadDbRoGrant,
  roundRequestedSub,
  roundSettledSub,
  watchdogTickSub,
  creditExhaustedSub,
  creditLowSub,
  workflowFailureSub,
];

// ============================================================================
// STACK OUTPUTS
// ============================================================================

export const workspaceId = stateDb.workspaceId;
export const databaseId = stateDb.databaseId;
export const kbRootPath = kbRoot;
export const controllerFunctionId = controllerFn.functionId;
export const roundWorkflowId = roundWorkflow.workflowId;
export const watchdogScheduleId = watchdogSchedule.scheduleId;
export const leadAgentId = leadAgent.agentId;
export const plannerAgentId = plannerAgent.agentId;
export const builderAgentId = builderAgent.agentId;
export const verifierAgentId = verifierAgent.agentId;
export const triageAgentId = triageAgent.agentId;
export const consolidatorAgentId = consolidatorAgent.agentId;
export const reviewConsoleUrl = reviewWebsite.url;
