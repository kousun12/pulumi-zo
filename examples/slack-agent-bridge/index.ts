/**
 * Shared Slack Plumbing Demo using the reusable `SlackAgentBridge` ComponentResource.
 *
 * Shows how a single Pulumi component gives ANY Zo Agent its own signed Slack webhook,
 * persistent thread-to-conversation memory in one shared Postgres database, and
 * idempotent delivery receipts — in ~6 lines per bot.
 */

import * as pulumi from "@pulumi/pulumi";
import {
  SlackAgentBridge,
  ZoAgent,
  ZoDatabase,
  ZoFolder,
  ZoGrant,
  ZoKnowledgeFile,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("slack-demo");
const stackName = pulumi.getStack();
const tag = `slack-bridge-${stackName}`;
const model = cfg.get("agentModel") || "zo:openai/gpt-6-luna";

// 1. One shared Postgres database holding thread-to-session mappings for all Slack bots
const slackDb = new ZoDatabase("shared-slack-db", {
  auth,
  displayName: `Shared Slack Platform DB (${stackName})`,
  description: "Maps Slack threads to persistent Zo Agent sessions and stores delivery receipts.",
  schemaSql: `
    create table if not exists slack_thread_sessions (
      app_slug text not null,
      channel_id text not null,
      thread_ts text not null,
      agent_session_id text not null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      primary key (app_slug, channel_id, thread_ts)
    );
    create table if not exists slack_deliveries (
      event_id text primary key,
      app_slug text not null,
      channel_id text not null,
      thread_ts text not null,
      status text not null,
      detail jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    );
  `,
  tag,
});

// 2. Shared handbook folder so both Slack assistants answer from real company docs
const handbookFolder = new ZoFolder("company-handbook-folder", {
  auth,
  folderPath: `/workspace/Handbook-${stackName}`,
});

const handbookGuide = new ZoKnowledgeFile(
  "company-handbook-guide",
  {
    auth,
    parentPath: `/workspace/Handbook-${stackName}`,
    fileName: "GUIDE.md",
    content: [
      "# Team Workspace Guide",
      "",
      "- **Who owns what:** Check `/workspace/Atlas` for every system's owner and status.",
      "- **Support escalations:** Delicate customer questions become tasks with draft replies.",
      "- **Deploy policy:** All production changes pass spec approval and PR checks before merging.",
      "",
    ].join("\n"),
  },
  { dependsOn: [handbookFolder] },
);

// 3. Two distinct Agents — neither needs to know anything about Slack webhooks or signatures
const conciergeAgent = new ZoAgent("workspace-concierge-agent", {
  auth,
  displayName: `Workspace Concierge (${stackName})`,
  description: "Answers teammate questions about workspace systems, spend, and open tasks.",
  model,
  reasoning: "low",
  systemPrompt:
    "You are the Workspace Concierge. Give crisp, factual answers grounded in the attached team handbook and workspace state. If you cannot verify a detail, say so plainly.",
  contextFiles: [handbookGuide.fileId],
  tag,
});

const opsHelperAgent = new ZoAgent("ops-helper-agent", {
  auth,
  displayName: `Ops Q&A Helper (${stackName})`,
  description: "Helps teammates find runbooks, owners, and release status from Slack.",
  model,
  reasoning: "low",
  systemPrompt:
    "You are the Ops Q&A Helper. Point teammates to the right runbook, owner, and checklist in 3-5 concise bullets.",
  contextFiles: [handbookGuide.fileId],
  tag,
});

// Least-privilege read-only Knowledge access for both agents
new ZoGrant("concierge-kb-read", {
  auth,
  assigneeType: "agent",
  assigneeId: conciergeAgent.agentId,
  scopeType: "folder",
  scopeId: handbookFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

new ZoGrant("ops-helper-kb-read", {
  auth,
  assigneeType: "agent",
  assigneeId: opsHelperAgent.agentId,
  scopeType: "folder",
  scopeId: handbookFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

// 4. Attach Slack to BOTH Agents using the same reusable ComponentResource!
const conciergeBridge = new SlackAgentBridge("concierge-slack", {
  auth,
  slug: `concierge-${stackName}`,
  displayName: `Workspace Concierge (${stackName})`,
  agentId: conciergeAgent.agentId,
  databaseId: slackDb.databaseId,
  tag,
});

const opsBridge = new SlackAgentBridge("ops-helper-slack", {
  auth,
  slug: `ops-helper-${stackName}`,
  displayName: `Ops Helper (${stackName})`,
  agentId: opsHelperAgent.agentId,
  databaseId: slackDb.databaseId,
  tag,
});

export const sharedDatabaseId = slackDb.databaseId;
export const conciergeWebhookUrl = conciergeBridge.webhookUrl;
export const opsHelperWebhookUrl = opsBridge.webhookUrl;
export const conciergeMentionEvent = conciergeBridge.mentionEventType;
export const opsHelperMentionEvent = opsBridge.mentionEventType;
