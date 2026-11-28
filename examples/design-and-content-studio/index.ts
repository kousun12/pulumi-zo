/**
 * Design & Content Studio (`design-and-content-studio`).
 *
 * Shows how non-engineering teams use the exact same composable Zo primitives:
 *   1. Design Partner Agent: turns incoming design asks into tracked Tasks, refreshes
 *      design-system context on a 15-min schedule, and publishes clickable HTML wireframes
 *      straight to a signed-in `kind: "kb"` Design Reviews Website.
 *   2. Content Editor Agent: grounded in reusable brand/voice Knowledge skill files (`skillFiles`).
 *   3. Public Showcase Website: zero-deploy public page served directly from Knowledge.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import {
  ZoAgent,
  ZoEvent,
  ZoFolder,
  ZoGrant,
  ZoKnowledgeFile,
  ZoSchedule,
  ZoWebsite,
  defaultAuth,
} from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("studio");
const stackName = pulumi.getStack();
const tag = `design-content-studio-${stackName}`;
const model = cfg.get("agentModel") || "zo:google/gemini-4-neon";
const editorModel = cfg.get("editorModel") || "zo:openai/gpt-6-luna";

const studioRoot = `/workspace/Studio-${stackName}`;
const reviewsDir = `${studioRoot}/design-reviews`;
const showcaseDir = `${studioRoot}/public-showcase`;
const skillsDir = `${studioRoot}/skills`;

// 1. Knowledge Structure: Private Design Reviews + Public Showcase + Reusable Brand Skills
const rootFolder = new ZoFolder("studio-root-folder", { auth, folderPath: studioRoot });
const reviewsFolder = new ZoFolder("studio-reviews-folder", { auth, folderPath: reviewsDir }, { dependsOn: [rootFolder] });
const showcaseFolder = new ZoFolder("studio-showcase-folder", { auth, folderPath: showcaseDir }, { dependsOn: [rootFolder] });
const skillsFolder = new ZoFolder("studio-skills-folder", { auth, folderPath: skillsDir }, { dependsOn: [rootFolder] });

const reviewsIndex = new ZoKnowledgeFile(
  "design-reviews-index",
  {
    auth,
    parentPath: reviewsDir,
    fileName: "index.html",
    content: fs.readFileSync(path.join(__dirname, "assets", "reviews-index.html"), "utf8"),
    preserveIfModified: true,
  },
  { dependsOn: [reviewsFolder] },
);

const showcaseIndex = new ZoKnowledgeFile(
  "public-showcase-index",
  {
    auth,
    parentPath: showcaseDir,
    fileName: "index.html",
    content: fs.readFileSync(path.join(__dirname, "assets", "showcase-index.html"), "utf8"),
  },
  { dependsOn: [showcaseFolder] },
);

const designSystemDoc = new ZoKnowledgeFile(
  "design-system-context",
  {
    auth,
    parentPath: studioRoot,
    fileName: "DESIGN_SYSTEM.md",
    content: [
      "# Product Design System Tokens",
      "",
      "- **Typography:** Clean geometric sans-serif for UI, monospace for labels and metrics.",
      "- **Layout:** 12-column responsive grid, generous whitespace, clear primary CTA per view.",
      "- **Wireframe standard:** Output self-contained HTML previews into the Design Reviews folder so teammates can click through immediately.",
      "",
    ].join("\n"),
  },
  { dependsOn: [rootFolder] },
);

const voiceSkill = new ZoKnowledgeFile(
  "brand-voice-skill",
  {
    auth,
    parentPath: skillsDir,
    fileName: "brand-voice.md",
    content: [
      "# Skill: Brand Voice & Editorial Polish",
      "",
      "- Write plainly, concretely, and respectfully—avoid empty hype or buzzwords.",
      "- Lead with why the reader should care in the first two sentences.",
      "- Perform one focused editorial pass at a time and preserve the author's voice.",
      "",
    ].join("\n"),
  },
  { dependsOn: [skillsFolder] },
);

// 2. Design Ask Event & 15-Minute Context Refresh Schedule
const designAskEvent = new ZoEvent("design-ask-event", {
  auth,
  name: `studio_${stackName.replace(/[^a-z0-9_]/gi, "_")}.design_ask`,
  displayName: `Design Ask Received (${stackName})`,
  description: "Fired when a teammate asks the Design Partner for a brief and wireframe options.",
  payloadSchema: {
    type: "object",
    additionalProperties: false,
    required: ["requester", "prompt"],
    properties: {
      requester: { type: "string", maxLength: 120 },
      prompt: { type: "string", maxLength: 3000 },
      channel_ref: { type: "string", maxLength: 120 },
    },
  },
  filterPaths: ["/requester"],
  tag,
});

const refreshContextSchedule = new ZoSchedule("design-context-refresh-schedule", {
  auth,
  displayName: `Refresh Design Context (${stackName})`,
  description: "Keeps design-system reference files fresh every 15 minutes.",
  rrule: "FREQ=MINUTELY;INTERVAL=15",
  lifecycle: "paused",
  data: { role: "refresh-design-context" },
  tag,
});

// 3. Creative Agents: Design Partner + Focused Content Editor
const designPartnerAgent = new ZoAgent("design-partner-agent", {
  auth,
  displayName: `Design Partner (${stackName})`,
  description: "Turns product design requests into tracked tasks, briefs, and clickable HTML wireframes.",
  model,
  reasoning: "high",
  systemPrompt:
    "You are the Design Partner. Every request becomes a tracked task so nothing is lost. For design asks, write a short product brief and generate clickable HTML wireframe options inside the Design Reviews folder using DESIGN_SYSTEM.md.",
  contextFiles: [designSystemDoc.fileId],
  tag,
});

const contentEditorAgent = new ZoAgent("content-editor-agent", {
  auth,
  displayName: `Draftroom Content Editor (${stackName})`,
  description: "Performs focused editorial passes on drafts grounded in shared marketing skill files.",
  model: editorModel,
  reasoning: "medium",
  systemPrompt:
    "You are the Draftroom Content Editor. Perform one clear, constructive editing pass at a time using the attached brand voice skill while keeping the writer in control.",
  skillFiles: [voiceSkill.fileId],
  tag,
});

// Scoped grants: Design Partner writes ONLY inside Design Reviews; Editor is read-only on Skills
new ZoGrant("grant-designer-reviews-rw", {
  auth,
  assigneeType: "agent",
  assigneeId: designPartnerAgent.agentId,
  scopeType: "folder",
  scopeId: reviewsFolder.folderId,
  policyIds: ["policy_zo_knowledge_full_access"],
});

new ZoGrant("grant-editor-skills-ro", {
  auth,
  assigneeType: "agent",
  assigneeId: contentEditorAgent.agentId,
  scopeType: "folder",
  scopeId: skillsFolder.folderId,
  policyIds: ["policy_zo_knowledge_read"],
});

// 4. Two Instant Zero-Compute KB Websites (Private Team Reviews + Public Showcase)
const reviewsSite = new ZoWebsite(
  "design-reviews-site",
  {
    auth,
    slug: cfg.get("reviewsSlug") || `design-reviews-${stackName}`,
    displayName: `Design Reviews (${stackName})`,
    description: "Signed-in team gallery for clickable wireframes generated by Design Partner.",
    kbPath: reviewsDir,
    access: "authenticated",
    tag,
  },
  { dependsOn: [reviewsIndex] },
);

const showcaseSite = new ZoWebsite(
  "public-showcase-site",
  {
    auth,
    slug: cfg.get("showcaseSlug") || `product-showcase-${stackName}`,
    displayName: `Product Showcase (${stackName})`,
    description: "Public product showcase page served directly from Knowledge.",
    kbPath: showcaseDir,
    access: "public",
    tag,
  },
  { dependsOn: [showcaseIndex] },
);

void [designAskEvent, refreshContextSchedule];

export const designPartnerAgentId = designPartnerAgent.agentId;
export const contentEditorAgentId = contentEditorAgent.agentId;
export const designReviewsUrl = reviewsSite.url;
export const publicShowcaseUrl = showcaseSite.url;
export const designAskEventType = designAskEvent.eventType;
