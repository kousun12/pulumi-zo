/**
 * Personal Coder Machine — protected, cloneable, serverless coding environment on Zo.
 *
 * Uses the reusable `PersonalCoder` ComponentResource to provision:
 *   1. A base Linux/Node machine image (imported once or adopted if already present)
 *   2. A `protected` Zo Machine (sleeps on idle, auto-wakes on use) ready for Claude Code,
 *      Codex CLI, and Antigravity CLI (`agy`) logged into your own subscriptions
 *   3. A `protected` GitHub Connection wired strictly via Modal Outbound Policy so your
 *      fine-grained PAT is injected at the HTTPS egress proxy (`github.com` + `api.github.com`)
 *      and NEVER enters the machine environment, filesystem, or saved snapshots
 *   4. An optional reusable `protected` filesystem snapshot once you finish signing in
 *   5. Optional parallel workstream clones booted straight from that saved snapshot
 *
 * Everything defaults to `visibility: "protected"` so your personal CLI logins stay private.
 */

import * as pulumi from "@pulumi/pulumi";
import { PersonalCoder, ZoVisibility, defaultAuth } from "@zo/pulumi";

const auth = defaultAuth("zo");
const cfg = new pulumi.Config("coder");
const stackName = pulumi.getStack();

const coderName = cfg.get("name") || `personal-coder-${stackName}`;
const visibility = (cfg.get("visibility") as ZoVisibility | undefined) || "protected";
const discoverableByWorkspace = cfg.getBoolean("discoverableByWorkspace") ?? true;
const workspaceMembersGroupId = cfg.get("workspaceMembersGroupId");
const baseRegistryRef = cfg.get("baseRegistryRef") || "docker.io/library/node:22-bookworm";
const baseImageId = cfg.get("baseImageId");
const snapshotImageId = cfg.get("snapshotImageId");
const captureSnapshot = cfg.getBoolean("captureSnapshot") ?? false;
const clones = cfg.getObject<string[]>("clones") || [];

// Supply either an existing `protected` GitHub connection ID (keeps PAT out of Pulumi state)
// OR a Pulumi secret `coder:githubToken` so Pulumi creates and manages the protected connection.
const githubConnectionId = cfg.get("githubConnectionId");
const githubToken = cfg.getSecret("githubToken");

const coder = new PersonalCoder("personal-coder", {
  auth,
  name: coderName,
  visibility,
  discoverableByWorkspace,
  ...(workspaceMembersGroupId ? { workspaceMembersGroupId } : {}),
  baseRegistryRef,
  ...(baseImageId ? { baseImageId } : {}),
  ...(snapshotImageId ? { snapshotImageId } : {}),
  ...(githubConnectionId ? { githubConnectionId } : {}),
  ...(githubToken ? { githubToken } : {}),
  vcpus: cfg.getNumber("vcpus") ?? 4,
  memoryMib: cfg.getNumber("memoryMib") ?? 8192,
  idleTimeoutSeconds: cfg.getNumber("idleTimeoutSeconds") ?? 3600,
  maxRunSeconds: cfg.getNumber("maxRunSeconds") ?? 86400,
  captureSnapshot,
  snapshotDisplayName: cfg.get("snapshotDisplayName") || `${coderName} — signed-in snapshot`,
  clones,
  tag: `personal-coder-${stackName}`,
});

export const machineId = coder.machineId;
export const resolvedBaseImageId = coder.baseImageId;
export const resolvedGithubConnectionId = coder.githubConnectionId;
export const savedSnapshotImageId = coder.snapshotImageId;
export const cloneMachineIds = coder.cloneMachineIds;
