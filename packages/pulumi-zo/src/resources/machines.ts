import * as pulumi from "@pulumi/pulumi";
import {
  ZoAuthConfig,
  assignTagsSafe,
  getZoClient,
  isNotFoundError,
  normalizeTags,
  stableStringify,
  stripUndefined,
} from "../client";

export type ZoVisibility = "workspace" | "protected";

export interface ZoMachineGpuArgs {
  type: string;
  count: number;
}

export type ZoOutboundHeaderFormat =
  | { type: "bearer" }
  | { type: "basic"; username: string }
  | { type: "raw" };

export interface ZoOutboundHeaderLocation {
  type: "header";
  name: string;
}

/**
 * Outbound HTTPS proxy header-injection rule (Modal Outbound Policy).
 *
 * The credential value is injected at the egress proxy and never enters the
 * machine's environment, filesystem, or saved snapshots.
 */
export interface ZoMachineOutboundPolicy {
  /** Zo Connection ID supplying the credential. */
  credential: pulumi.Input<string>;
  /** Credential slot name on the connection definition (e.g. `GH_TOKEN`, `api_key`). */
  slot: pulumi.Input<string>;
  /** Exact lowercase DNS hostnames (no wildcard/port/path). Omit to use the slot's declared injections. */
  hosts?: pulumi.Input<pulumi.Input<string>[]>;
  /** Where to inject the header. Omit to use the slot's declared injections. */
  location?: pulumi.Input<ZoOutboundHeaderLocation>;
  /** Header encoding format. Omit to use the slot's declared injections. */
  format?: pulumi.Input<ZoOutboundHeaderFormat>;
}

export interface ZoMachineArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** `protected` (private to owner and explicit grants) or `workspace` (all workspace members). Fixed at creation. */
  visibility?: pulumi.Input<ZoVisibility>;
  machineImageId: pulumi.Input<string>;
  /** Boot init mode: `none` (default, waits for exec) or `image` (boots image PID 1 / systemd). */
  init?: pulumi.Input<"none" | "image">;
  /** Optional main boot command (exec argv array, without a shell). */
  command?: pulumi.Input<pulumi.Input<string>[]>;
  vcpus: pulumi.Input<number>;
  memoryMib: pulumi.Input<number>;
  gpu?: pulumi.Input<ZoMachineGpuArgs>;
  idleStopEnabled?: pulumi.Input<boolean>;
  idleTimeoutSeconds?: pulumi.Input<number>;
  autoWake?: pulumi.Input<boolean>;
  maxRunSeconds?: pulumi.Input<number>;
  region?: pulumi.Input<string>;
  environment?: pulumi.Input<Record<string, pulumi.Input<string>>>;
  /** Connection IDs delivered as plaintext environment variables (machine also needs a use grant on each). */
  credentials?: pulumi.Input<pulumi.Input<string>[]>;
  /** Outbound HTTPS proxy header rules (credential never enters the machine or snapshots). */
  outboundNetworkPolicies?: pulumi.Input<pulumi.Input<ZoMachineOutboundPolicy>[]>;
  desiredState?: pulumi.Input<"running" | "stopped">;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

function serializeOutboundPolicies(policies: any[] | undefined): any[] {
  if (!Array.isArray(policies) || policies.length === 0) return [];
  return policies.map((p) => {
    const out: Record<string, unknown> = {
      credential: p.credential,
      slot: p.slot,
    };
    if (p.hosts !== undefined && p.hosts !== null) out.hosts = p.hosts;
    if (p.location !== undefined && p.location !== null) out.location = p.location;
    if (p.format !== undefined && p.format !== null) out.format = p.format;
    return out;
  });
}

const machineProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if (olds.machineImageId !== news.machineImageId) replaces.push("machineImageId");
    if ((olds.visibility || "workspace") !== (news.visibility || "workspace")) {
      replaces.push("visibility");
    }
    if ((olds.init || "none") !== (news.init || "none")) replaces.push("init");
    if (Number(olds.vcpus) !== Number(news.vcpus)) replaces.push("vcpus");
    if (Number(olds.memoryMib) !== Number(news.memoryMib)) replaces.push("memoryMib");
    if (stableStringify(olds.gpu || null) !== stableStringify(news.gpu || null)) {
      replaces.push("gpu");
    }
    if ((olds.region || "us") !== (news.region || "us")) replaces.push("region");
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: true };
    }

    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      Boolean(olds.idleStopEnabled ?? true) !== Boolean(news.idleStopEnabled ?? true) ||
      Number(olds.idleTimeoutSeconds ?? 600) !== Number(news.idleTimeoutSeconds ?? 600) ||
      Boolean(olds.autoWake ?? true) !== Boolean(news.autoWake ?? true) ||
      Number(olds.maxRunSeconds ?? 14400) !== Number(news.maxRunSeconds ?? 14400) ||
      (olds.desiredState || "running") !== (news.desiredState || "running") ||
      stableStringify(olds.command || null) !== stableStringify(news.command || null) ||
      stableStringify(olds.environment || {}) !== stableStringify(news.environment || {}) ||
      stableStringify(olds.credentials || []) !== stableStringify(news.credentials || []) ||
      stableStringify(serializeOutboundPolicies(olds.outboundNetworkPolicies)) !==
        stableStringify(serializeOutboundPolicies(news.outboundNetworkPolicies));
    return { changes, stables: ["machineId"] };
  },

  async create(inputs) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require("node:crypto") as typeof import("node:crypto");
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const visibility = inputs.visibility || "workspace";
    const init = inputs.init || "none";
    const idleStopEnabled = inputs.idleStopEnabled ?? true;
    const idleTimeoutSeconds = Number(inputs.idleTimeoutSeconds ?? 600);
    const autoWake = inputs.autoWake ?? true;
    const maxRunSeconds = Number(inputs.maxRunSeconds ?? 14400);
    const outboundPolicies = serializeOutboundPolicies(inputs.outboundNetworkPolicies);

    const created = await client.call("zo.machine.create", {
      workspace_id: workspaceId,
      display_name: inputs.displayName,
      description: inputs.description || "",
      visibility,
      init,
      source: { machine_image_id: inputs.machineImageId },
      resources: {
        vcpus: Number(inputs.vcpus),
        memory_mib: Number(inputs.memoryMib),
        ...(inputs.gpu ? { gpu: inputs.gpu } : {}),
      },
      lifecycle: {
        idle_stop_enabled: idleStopEnabled,
        idle_timeout_seconds: idleTimeoutSeconds,
        auto_wake: autoWake,
        max_run_seconds: maxRunSeconds,
      },
      idempotency_key: `pulumi-zo-create-${crypto.randomUUID()}`,
      ...(inputs.region ? { region: inputs.region } : {}),
      ...(inputs.command && inputs.command.length > 0 ? { command: inputs.command } : {}),
      ...(inputs.environment ? { environment: inputs.environment } : {}),
      ...(inputs.credentials && inputs.credentials.length > 0
        ? { credentials: inputs.credentials }
        : {}),
      ...(outboundPolicies.length > 0 ? { outbound_network_policies: outboundPolicies } : {}),
    });
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "machine", created.id, tags);
    }

    if (inputs.desiredState === "stopped") {
      const cur = await client.call("zo.machine.get", { machine_id: created.id });
      await client.call("zo.machine.stop", {
        machine_id: created.id,
        expected_revision: cur.revision,
        idempotency_key: `pulumi-zo-stop-${crypto.randomUUID()}`,
      });
    }

    return {
      id: created.id,
      outs: stripUndefined({
        ...inputs,
        description: inputs.description || "",
        visibility,
        init,
        idleStopEnabled,
        idleTimeoutSeconds,
        autoWake,
        maxRunSeconds,
        desiredState: inputs.desiredState || "running",
        machineId: created.id,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.machine.get", { machine_id: id });
      if (cur.state === "destroyed") return {};
      const refreshed = stripUndefined({
        ...props,
        machineId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        visibility: cur.visibility || props?.visibility || "workspace",
        desiredState: cur.state === "stopped" ? "stopped" : "running",
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require("node:crypto") as typeof import("node:crypto");
    const { client } = await getZoClient(news.auth);
    let cur = await client.call("zo.machine.get", { machine_id: id });
    const outboundPolicies = serializeOutboundPolicies(news.outboundNetworkPolicies);
    const updatePayload: Record<string, unknown> = {
      machine_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
      lifecycle: {
        idle_stop_enabled: news.idleStopEnabled ?? true,
        idle_timeout_seconds: Number(news.idleTimeoutSeconds ?? 600),
        auto_wake: news.autoWake ?? true,
        max_run_seconds: Number(news.maxRunSeconds ?? 14400),
      },
      environment: news.environment || {},
      credentials: news.credentials || [],
      outbound_network_policies: outboundPolicies,
    };
    if (news.command && news.command.length > 0) {
      updatePayload.command = news.command;
    } else if (_olds?.command && _olds.command.length > 0) {
      updatePayload.clear_command = true;
    }

    await client.call("zo.machine.update", updatePayload);

    cur = await client.call("zo.machine.get", { machine_id: id });
    if (news.desiredState === "stopped" && cur.state === "running") {
      await client.call("zo.machine.stop", {
        machine_id: id,
        expected_revision: cur.revision,
        idempotency_key: `pulumi-zo-stop-${crypto.randomUUID()}`,
      });
    } else if ((news.desiredState || "running") === "running" && cur.state === "stopped") {
      await client.call("zo.machine.resume", {
        machine_id: id,
        expected_revision: cur.revision,
        idempotency_key: `pulumi-zo-resume-${crypto.randomUUID()}`,
      });
    }

    return {
      outs: stripUndefined({
        ...news,
        description: news.description || "",
        visibility: news.visibility || "workspace",
        init: news.init || "none",
        desiredState: news.desiredState || "running",
        machineId: id,
      }),
    };
  },

  async delete(id, props) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const crypto = require("node:crypto") as typeof import("node:crypto");
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.machine.get", { machine_id: id });
      if (cur.state === "destroyed") return;
      await client.call("zo.machine.destroy", {
        machine_id: id,
        expected_revision: cur.revision,
        idempotency_key: `pulumi-zo-destroy-${crypto.randomUUID()}`,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoMachine extends pulumi.dynamic.Resource {
  declare public readonly machineId: pulumi.Output<string>;

  constructor(name: string, args: ZoMachineArgs, opts?: pulumi.CustomResourceOptions) {
    super(machineProvider, name, { machineId: undefined, ...args }, opts, "zo", "Machine");
  }
}
