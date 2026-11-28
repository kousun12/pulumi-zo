/**
 * Living Workspace Atlas (`living-workspace-atlas`).
 *
 * Deploys a daily read-only Librarian Agent that reconciles real workspace activity
 * against Knowledge documentation and publishes a zero-compute static HTML Atlas
 * directly from a Knowledge folder (`ZoWebsite` with `kbPath`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  ZoAgent,
  ZoFolder,
  ZoGrant,
  ZoKnowledgeFile,
  ZoSchedule,
  ZoServiceAccount,
  ZoTask,
  ZoWebsite,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("atlas");
const stackName = pulumi.getStack();
const tag = `living-atlas-${stackName}`;
const siteAccess = (cfg.get("siteAccess") || "authenticated") as "authenticated" | "public";
const siteSlug = cfg.get("siteSlug") || `workspace-atlas-${stackName}`;
const model = cfg.get("agentModel") || "zo:openai/gpt-6-luna";

const atlasRoot = `/workspace/Atlas-${stackName}`;
const siteDir = `${atlasRoot}/site`;

// 1. Knowledge Folders & Starter Atlas Pages (published live with zero build step!)
const atlasRootFolder = new ZoFolder("atlas-root-folder", { auth, folderPath: atlasRoot });
const atlasSiteFolder = new ZoFolder(
  "atlas-site-folder",
  { auth, folderPath: siteDir },
  { dependsOn: [atlasRootFolder] },
);

const indexHtml = new ZoKnowledgeFile(
  "atlas-index-html",
  {
    auth,
    parentPath: siteDir,
    fileName: "index.html",
    content: fs.readFileSync(path.join(__dirname, "assets", "index.html"), "utf8"),
    preserveIfModified: true,
  },
  { dependsOn: [atlasSiteFolder] },
);

const styleCss = new ZoKnowledgeFile(
  "atlas-style-css",
  {
    auth,
    parentPath: siteDir,
    fileName: "style.css",
    content: fs.readFileSync(path.join(__dirname, "assets", "style.css"), "utf8"),
  },
  { dependsOn: [atlasSiteFolder] },
);

const editorialGuide = new ZoKnowledgeFile(
  "atlas-editorial-guide",
  {
    auth,
    parentPath: atlasRoot,
    fileName: "EDITORIAL_GUIDE.md",
    content: [
      "# Workspace Atlas Editorial Guide",
      "",
      "1. Explain what each system is for, how work moves through it, whether it is active, and who to ask.",
      "2. Never invent facts. If something changed and cannot be verified, open a short clarifying task for the owner.",
      "3. Update the explanation only — never modify production schedules, workflows, or databases.",
      "",
    ].join("\n"),
  },
  { dependsOn: [atlasRootFolder] },
);

const checkpointFile = new ZoKnowledgeFile(
  "atlas-checkpoint",
  {
    auth,
    parentPath: atlasRoot,
    fileName: "CHECKPOINT.json",
    content: JSON.stringify({ last_reviewed_at: null, open_questions: [] }, null, 2),
    preserveIfModified: true,
  },
  { dependsOn: [atlasRootFolder] },
);

// 2. Daily Librarian Agent (strictly read-only across workspace; write ONLY inside Atlas folder!)
const librarianAgent = new ZoAgent("atlas-librarian-agent", {
  auth,
  displayName: `Workspace Librarian (${stackName})`,
  description: "Daily documentation maintainer keeping the living Workspace Atlas in sync with reality.",
  model,
  reasoning: "low",
  systemPrompt:
    "You are the daily Workspace Librarian. Inspect recent workspace changes and compare them against the Atlas HTML pages. Update stale documentation inside your Atlas folder so the live map stays accurate. Never guess unverified facts—create a short task asking the system owner instead.",
  contextFiles: [editorialGuide.fileId, checkpointFile.fileId],
  tag,
});

// Narrow write scope: Librarian can ONLY edit its own Atlas folder
const librarianAtlasWriteGrant = new ZoGrant("grant-librarian-atlas-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: librarianAgent.agentId,
  scopeType: "folder",
  scopeId: atlasRootFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

// 3. Daily 7am UTC Schedule + Runtime Service Account (created paused by default until ready)
const runtimeSa = new ZoServiceAccount("atlas-runtime-sa", {
  auth,
  name: `atlas-librarian-sa-${stackName}`,
  description: "Least-privilege service account for daily Atlas refresh schedules.",
  tag,
});

const dailyReviewSchedule = new ZoSchedule("atlas-daily-schedule", {
  auth,
  displayName: `Atlas Daily Review (${stackName})`,
  description: "Triggers the daily Workspace Librarian pass at 07:00 UTC.",
  rrule: "FREQ=DAILY;BYHOUR=7;BYMINUTE=0",
  lifecycle: (cfg.get("scheduleLifecycle") || "paused") as "paused" | "active",
  data: { role: "atlas-daily-review", atlas_root: atlasRoot },
  tag,
});

const onboardingTask = new ZoTask("atlas-setup-task", {
  auth,
  title: `Living Workspace Atlas Ready (${stackName})`,
  body: `Your zero-compute Knowledge Atlas is live. Saving any HTML file in \`${siteDir}\` publishes immediately.`,
  status: "ready",
  tag,
});

// 4. Zero-Compute KB-Backed ZoWebsite (saving index.html publishes instantly!)
const atlasSite = new ZoWebsite(
  "atlas-kb-website",
  {
    auth,
    slug: siteSlug,
    displayName: `Workspace Atlas (${stackName})`,
    description: "Live operator map served directly from Knowledge with zero build step.",
    kbPath: siteDir,
    spaFallback: false,
    access: siteAccess,
    tag,
  },
  { dependsOn: [indexHtml, styleCss] },
);

void [librarianAtlasWriteGrant, runtimeSa, dailyReviewSchedule, onboardingTask];

export const atlasFolderPath = atlasRoot;
export const atlasSitePath = siteDir;
export const librarianAgentId = librarianAgent.agentId;
export const scheduleId = dailyReviewSchedule.scheduleId;
export const atlasUrl = atlasSite.url;
