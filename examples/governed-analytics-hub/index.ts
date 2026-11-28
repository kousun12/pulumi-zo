/**
 * Governed Analytics Hub (`governed-analytics-hub`).
 *
 * Pairs human-reviewed metric definitions in Knowledge with daily freshness checks,
 * monthly cost/drift backstops, a strictly read-only Data Analyst Agent that cites
 * every number's definition, and a standing Analytics Dashboard Website.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  ZoAgent,
  ZoDatabase,
  ZoEvent,
  ZoFolder,
  ZoFunction,
  ZoGrant,
  ZoKnowledgeFile,
  ZoSchedule,
  ZoWebsite,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("analytics");
const stackName = pulumi.getStack();
const tag = `governed-analytics-${stackName}`;
const model = cfg.get("agentModel") || "zo:openai/gpt-6-luna";

const schemaSql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
const kbPath = `/workspace/DataKnowledge-${stackName}`;

// 1. Governed Metric Definitions & Warehouse Snapshot Store
const metricsDb = new ZoDatabase("analytics-metrics-db", {
  auth,
  displayName: `Governed Analytics DB (${stackName})`,
  description: "Daily KPI snapshots and data-quality check results.",
  schemaSql,
  tag,
});

const dataFolder = new ZoFolder("data-knowledge-folder", { auth, folderPath: kbPath });

const definitionsDoc = new ZoKnowledgeFile(
  "metric-definitions-doc",
  {
    auth,
    parentPath: kbPath,
    fileName: "DEFINITIONS.md",
    content: [
      "# Official Metric Definitions (Source of Record)",
      "",
      "## Active Workspaces (`#active-workspaces`)",
      "- Count of distinct non-internal workspaces with >= 1 user-initiated action in the trailing 7 UTC days.",
      "- Trap: exclude internal test workspaces and automated health pings.",
      "",
      "## Net MRR (`#net-mrr`)",
      "- Active recurring subscription revenue in USD net of refunds and coupons, measured at 00:00 UTC.",
      "",
      "## Median API Latency (`#api-latency`)",
      "- p50 duration (ms) across non-streaming public API calls in the trailing 24 hours.",
      "",
    ].join("\n"),
  },
  { dependsOn: [dataFolder] },
);

// 2. Git-Sync Event for Definition Updates + Daily / Monthly Check Schedules
const defsChangedEvent = new ZoEvent("data-definitions-changed-event", {
  auth,
  name: `analytics_${stackName.replace(/[^a-z0-9_]/gi, "_")}.definitions_changed`,
  displayName: `Data Definitions Changed (${stackName})`,
  description: "Fired when the governed metrics repository merges a human-reviewed definition change.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["commit_sha", "changed_files"],
    properties: {
      commit_sha: { type: "string", maxLength: 64 },
      changed_files: { type: "array", items: { type: "string", maxLength: 200 } },
    },
  },
  filterPaths: ["/commit_sha"],
  tag,
});

const dailySyncSchedule = new ZoSchedule("analytics-daily-run-schedule", {
  auth,
  displayName: `Analytics Daily Refresh & Checks (${stackName})`,
  description: "Runs the morning warehouse sync and data freshness assertions.",
  rrule: "FREQ=DAILY;BYHOUR=6;BYMINUTE=0",
  lifecycle: "paused",
  data: { role: "analytics-daily-run" },
  tag,
});

const monthlyCostSchedule = new ZoSchedule("analytics-monthly-cost-schedule", {
  auth,
  displayName: `Analytics Monthly Cost & Drift Audit (${stackName})`,
  description: "Runs on the 1st of every month to prepare the cost report and check schema drift.",
  rrule: "FREQ=MONTHLY;BYMONTHDAY=1;BYHOUR=12;BYMINUTE=0",
  lifecycle: "paused",
  data: { role: "analytics-monthly-audit" },
  tag,
});

// 3. Strictly Read-Only Data Analyst Agent
const analystAgent = new ZoAgent("data-analyst-agent", {
  auth,
  displayName: `Governed Data Analyst (${stackName})`,
  description: "Answers business questions using only human-reviewed metric definitions and cites every number.",
  model,
  reasoning: "medium",
  systemPrompt:
    "You are the company Data Analyst. Always apply the agreed definitions in DEFINITIONS.md, watch out for listed data traps, and cite the exact definition section and date alongside every number you report. Never invent undefined metrics.",
  contextFiles: [definitionsDoc.fileId],
  tag,
});

new ZoGrant("grant-analyst-db-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: analystAgent.agentId,
  scopeType: "database",
  scopeId: metricsDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

new ZoGrant("grant-analyst-kb-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: analystAgent.agentId,
  scopeType: "folder",
  scopeId: dataFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

// 4. Standing Read-Only Analytics Dashboard Website
const dashboardFn = new ZoFunction("analytics-dashboard-fn", {
  auth,
  displayName: `analytics-dashboard-${stackName}`,
  description: "Read-only standing dashboard showing daily KPIs and definition links.",
  sourceFilePath: path.join(__dirname, "functions", "dashboard.py"),
  runtimeConfig: {
    database_id: metricsDb.databaseId,
    definitions_path: definitionsDoc.filePath,
  },
  timeoutSeconds: 30,
  invokeEnabled: false,
  httpEnabled: true,
  tag,
});

const dashDbGrant = new ZoGrant("grant-analytics-dash-db-ro", {
  auth,
  assigneeType: "function",
  assigneeId: dashboardFn.functionId,
  scopeType: "database",
  scopeId: metricsDb.databaseId,
  policyIds: ["policy_zo_database_query"],
});

const dashboardSite = new ZoWebsite(
  "analytics-dashboard-site",
  {
    auth,
    slug: cfg.get("siteSlug") || `analytics-hub-${stackName}`,
    displayName: `Governed Analytics Dashboard (${stackName})`,
    description: "Standing executive metrics dashboard backed by Postgres and governed definitions.",
    functionId: dashboardFn.functionId,
    deploymentId: dashboardFn.deploymentId,
    access: (cfg.get("siteAccess") || "authenticated") as "authenticated" | "public",
    tag,
  },
  { dependsOn: [dashDbGrant] },
);

void [defsChangedEvent, dailySyncSchedule, monthlyCostSchedule];

export const databaseId = metricsDb.databaseId;
export const definitionsPath = definitionsDoc.filePath;
export const analystAgentId = analystAgent.agentId;
export const dashboardUrl = dashboardSite.url;
