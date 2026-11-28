import * as pulumi from "@pulumi/pulumi";
import { ZoAuthConfig } from "../client";
import { ZoConnection } from "../resources/connections";
import { ZoGrant } from "../resources/identity";
import { ZoKnowledgeFile } from "../resources/knowledge";
import { ZoMachineImage } from "../resources/machine-images";
import { ZoMachine, ZoMachineOutboundPolicy, ZoVisibility } from "../resources/machines";

export interface PersonalCoderArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  /** Machine & resource prefix (e.g. `rob-coder`, `alex-coder`). */
  name: string;
  /** Human-readable description of who this coder is for. */
  description?: string;
  /**
   * Visibility for the coder machine, snapshot image, and any clones.
   * Defaults to `"protected"` so personal CLI logins stay private to the owner.
   */
  visibility?: ZoVisibility;
  /**
   * Optional pre-baked snapshot image ID (e.g. from an earlier login + snapshot cycle).
   * When set, the primary machine and clones boot straight from this image.
   */
  snapshotImageId?: pulumi.Input<string>;
  /**
   * Optional existing base image ID (if omitted, imports `baseRegistryRef` with `adoptExisting: true`).
   */
  baseImageId?: pulumi.Input<string>;
  /** Docker Hub linux/amd64 base image to import when neither `snapshotImageId` nor `baseImageId` is set. */
  baseRegistryRef?: string;
  /** vCPUs per coder machine (default: 4). */
  vcpus?: number;
  /** Memory in MiB per coder machine (default: 8192). */
  memoryMib?: number;
  /** Idle stop timeout in seconds (default: 3600 = 1 hour). */
  idleTimeoutSeconds?: number;
  /** Maximum single run duration in seconds (default: 86400 = 24 hours). */
  maxRunSeconds?: number;
  /** Desired state for the primary coder machine (`"running"` or `"stopped"`, default: `"running"`). */
  desiredState?: pulumi.Input<"running" | "stopped">;
  /**
   * Optional fine-grained GitHub PAT (pass as a Pulumi secret) to create a `protected`
   * Zo Connection with `GH_TOKEN`. Mutually exclusive with `githubConnectionId`.
   *
   * Tip: to keep the PAT out of Pulumi state completely, create the protected connection
   * once via `zo connection create` and pass its ID in `githubConnectionId`.
   */
  githubToken?: pulumi.Input<string>;
  /**
   * Optional existing `protected` Zo Connection ID holding a fine-grained GitHub PAT.
   * Mutually exclusive with `githubToken`.
   */
  githubConnectionId?: pulumi.Input<string>;
  /** Credential slot name on the GitHub connection (default: `"GH_TOKEN"`). */
  githubSlot?: string;
  /**
   * When true, use the slot's declared default injections instead of explicit
   * `github.com` (Basic) + `api.github.com` (Bearer) outbound proxy rules.
   */
  useSlotDefaultInjections?: boolean;
  /**
   * Set to `true` after signing into your CLIs (`claude`, `codex`, `agy`) and cloning
   * your repos to capture a reusable filesystem snapshot image of the primary machine.
   */
  captureSnapshot?: boolean;
  /** Display name for the captured snapshot image (default: `<name> — signed-in coder snapshot`). */
  snapshotDisplayName?: string;
  /**
   * Optional list of parallel clone names (e.g. `["feature-a", "bugfix-b"]`) to spawn
   * from the saved snapshot image. Each clone gets its own independent disk, inherits
   * all signed-in CLIs, and receives its own proxy-injected GitHub grant.
   */
  clones?: string[];
  /** Extra non-secret environment variables on the coder machine(s). */
  environment?: Record<string, pulumi.Input<string>>;
  /** Optional Knowledge folder path where a concise operating guide will be written. */
  runbookFolderPath?: string;
  /** Optional tag applied across all created resources. */
  tag?: pulumi.Input<string>;
}

/**
 * Reusable `PersonalCoder` ComponentResource.
 *
 * Provisions a serverless, cloneable personal coding machine on Zo — **protected by default** —
 * designed to hold your authenticated coding CLIs (`claude`, `codex`, `agy`), save a reusable
 * filesystem snapshot image once signed in, and inject GitHub pull/push/PR access strictly at
 * the outbound HTTPS proxy so your PAT never enters the machine or any saved image.
 */
export class PersonalCoder extends pulumi.ComponentResource {
  public readonly baseImageId: pulumi.Output<string>;
  public readonly machineId: pulumi.Output<string>;
  public readonly githubConnectionId?: pulumi.Output<string>;
  public readonly snapshotImageId?: pulumi.Output<string>;
  public readonly cloneMachineIds: Record<string, pulumi.Output<string>> = {};
  public readonly runbookFileId?: pulumi.Output<string>;

  constructor(name: string, args: PersonalCoderArgs, opts?: pulumi.ComponentResourceOptions) {
    super("zo:components:PersonalCoder", name, args, opts);

    if (args.githubToken && args.githubConnectionId) {
      throw new Error(
        `PersonalCoder "${name}": pass either githubToken or githubConnectionId, not both.`,
      );
    }

    const childOpts: pulumi.CustomResourceOptions = { parent: this };
    const visibility: ZoVisibility = args.visibility ?? "protected";
    const vcpus = args.vcpus ?? 4;
    const memoryMib = args.memoryMib ?? 8192;
    const idleTimeoutSeconds = args.idleTimeoutSeconds ?? 3600;
    const maxRunSeconds = args.maxRunSeconds ?? 86400;
    const githubSlot = args.githubSlot ?? "GH_TOKEN";

    // 1. Resolve the machine image (pre-baked snapshot > explicit base image > imported OCI base)
    if (args.snapshotImageId) {
      this.baseImageId = pulumi.output(args.snapshotImageId);
    } else if (args.baseImageId) {
      this.baseImageId = pulumi.output(args.baseImageId);
    } else {
      const registryRef = args.baseRegistryRef ?? "docker.io/library/node:22-bookworm";
      const baseImg = new ZoMachineImage(
        `${name}-base-image`,
        {
          auth: args.auth,
          displayName: `${args.name} base (${registryRef.split("/").pop()})`,
          description: `Base OCI image for ${args.name}.`,
          visibility,
          source: { kind: "registry", ref: registryRef },
          adoptExisting: true,
          tag: args.tag,
        },
        childOpts,
      );
      this.baseImageId = baseImg.machineImageId;
    }

    // 2. Resolve or create the protected GitHub connection (never baked into the image)
    let resolvedConnId: pulumi.Output<string> | undefined;
    if (args.githubToken) {
      const ghConn = new ZoConnection(
        `${name}-github-connection`,
        {
          auth: args.auth,
          displayName: `GitHub (${args.name})`,
          description: `Protected fine-grained GitHub PAT for ${args.name} (injected via outbound proxy).`,
          visibility: "protected",
          domain: "github.com",
          values: { [githubSlot]: pulumi.secret(args.githubToken) },
          tag: args.tag,
        },
        childOpts,
      );
      resolvedConnId = ghConn.connectionId;
    } else if (args.githubConnectionId) {
      resolvedConnId = pulumi.output(args.githubConnectionId);
    }
    this.githubConnectionId = resolvedConnId;

    const buildOutboundPolicies = (
      connId?: pulumi.Output<string>,
    ): ZoMachineOutboundPolicy[] | undefined => {
      if (!connId) return undefined;
      if (args.useSlotDefaultInjections) {
        return [{ credential: connId, slot: githubSlot }];
      }
      return [
        {
          credential: connId,
          slot: githubSlot,
          hosts: ["github.com"],
          location: { type: "header", name: "Authorization" },
          format: { type: "basic", username: "x-access-token" },
        },
        {
          credential: connId,
          slot: githubSlot,
          hosts: ["api.github.com"],
          location: { type: "header", name: "Authorization" },
          format: { type: "bearer" },
        },
      ];
    };

    const machineEnv: Record<string, pulumi.Input<string>> = {
      ...(resolvedConnId ? { GH_TOKEN: "zo-proxy-injected", GIT_TERMINAL_PROMPT: "0" } : {}),
      ...(args.environment || {}),
    };

    // 3. Create the primary serverless coding machine (protected by default)
    const primaryMachine = new ZoMachine(
      `${name}-machine`,
      {
        auth: args.auth,
        displayName: args.name,
        description:
          args.description ??
          "Personal serverless coding machine with authenticated CLIs and proxy-injected GitHub access.",
        visibility,
        machineImageId: this.baseImageId,
        init: "none",
        vcpus,
        memoryMib,
        idleStopEnabled: true,
        idleTimeoutSeconds,
        autoWake: true,
        maxRunSeconds,
        environment: Object.keys(machineEnv).length > 0 ? machineEnv : undefined,
        outboundNetworkPolicies: buildOutboundPolicies(resolvedConnId),
        desiredState: args.desiredState ?? "running",
        tag: args.tag,
      },
      childOpts,
    );
    this.machineId = primaryMachine.machineId;

    // 4. Grant the primary machine narrow use access to the GitHub connection
    if (resolvedConnId) {
      new ZoGrant(
        `${name}-github-grant`,
        {
          auth: args.auth,
          assigneeType: "machine",
          assigneeId: primaryMachine.machineId,
          scopeType: "connection",
          scopeId: resolvedConnId,
          policyIds: ["policy_zo_connection_use_credential"],
          ...(visibility === "workspace"
            ? { acknowledgeBoundAccounts: [resolvedConnId] }
            : {}),
        },
        childOpts,
      );
    }

    // 5. Optionally capture a reusable filesystem snapshot once CLIs are signed in
    let cloneSourceImageId: pulumi.Output<string> | undefined = args.snapshotImageId
      ? pulumi.output(args.snapshotImageId)
      : undefined;

    if (args.captureSnapshot) {
      const snapshot = new ZoMachineImage(
        `${name}-snapshot`,
        {
          auth: args.auth,
          displayName: args.snapshotDisplayName ?? `${args.name} — signed-in coder snapshot`,
          description:
            `Reusable ${visibility} filesystem snapshot of ${args.name} with signed-in coding CLIs and repos. ` +
            "GitHub credentials are never baked in; each cloned machine uses its own outbound proxy policy.",
          visibility,
          source: {
            kind: "machine_snapshot",
            machineId: primaryMachine.machineId,
            timeoutSeconds: 180,
          },
          tag: args.tag,
        },
        { ...childOpts, dependsOn: [primaryMachine] },
      );
      this.snapshotImageId = snapshot.machineImageId;
      cloneSourceImageId = snapshot.machineImageId;
    }

    // 6. Optionally spawn parallel ephemeral clones from the saved snapshot image
    for (const cloneLabel of args.clones || []) {
      const targetImage = cloneSourceImageId ?? this.baseImageId;
      const cloneMachine = new ZoMachine(
        `${name}-clone-${cloneLabel}`,
        {
          auth: args.auth,
          displayName: `${args.name}-${cloneLabel}`,
          description: `Parallel workstream clone (${cloneLabel}) booted from ${args.name}'s saved image.`,
          visibility,
          machineImageId: targetImage,
          init: "none",
          vcpus,
          memoryMib,
          idleStopEnabled: true,
          idleTimeoutSeconds,
          autoWake: true,
          maxRunSeconds,
          environment: Object.keys(machineEnv).length > 0 ? machineEnv : undefined,
          outboundNetworkPolicies: buildOutboundPolicies(resolvedConnId),
          desiredState: "running",
          tag: args.tag,
        },
        childOpts,
      );
      this.cloneMachineIds[cloneLabel] = cloneMachine.machineId;

      if (resolvedConnId) {
        new ZoGrant(
          `${name}-clone-${cloneLabel}-github-grant`,
          {
            auth: args.auth,
            assigneeType: "machine",
            assigneeId: cloneMachine.machineId,
            scopeType: "connection",
            scopeId: resolvedConnId,
            policyIds: ["policy_zo_connection_use_credential"],
            ...(visibility === "workspace"
              ? { acknowledgeBoundAccounts: [resolvedConnId] }
              : {}),
          },
          childOpts,
        );
      }
    }

    // 7. Optional Knowledge runbook
    if (args.runbookFolderPath) {
      const runbook = new ZoKnowledgeFile(
        `${name}-runbook`,
        {
          auth: args.auth,
          parentPath: args.runbookFolderPath,
          fileName: `${args.name}.md`,
          content: [
            `# ${args.name}`,
            "",
            args.description ??
              "Serverless personal coding machine with signed-in CLI subscriptions and proxy-injected GitHub access.",
            "",
            "- **Visibility:** `" + visibility + "`",
            `- **Sizing:** ${vcpus} vCPU / ${memoryMib} MiB RAM · idle stop ${idleTimeoutSeconds}s · auto-wake enabled`,
            "- **GitHub boundary:** Fine-grained PAT stays in a `protected` Zo Connection and is injected only by the outbound HTTPS proxy (`github.com` Basic + `api.github.com` Bearer). No PAT lives in the filesystem or snapshots.",
            "- **Cloning:** After installing and authenticating `claude`, `codex`, and `agy`, set `captureSnapshot: true` (or run `zo machine snapshot`) and add branch names to `clones` to spin up independent parallel workspaces.",
            "",
          ].join("\n"),
        },
        childOpts,
      );
      this.runbookFileId = runbook.fileId;
    }

    this.registerOutputs({
      baseImageId: this.baseImageId,
      machineId: this.machineId,
      ...(this.githubConnectionId ? { githubConnectionId: this.githubConnectionId } : {}),
      ...(this.snapshotImageId ? { snapshotImageId: this.snapshotImageId } : {}),
      cloneMachineIds: this.cloneMachineIds,
      ...(this.runbookFileId ? { runbookFileId: this.runbookFileId } : {}),
    });
  }
}
