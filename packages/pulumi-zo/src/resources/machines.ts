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

export interface ZoMachineGpuArgs {
  type: string;
  count: number;
}

export interface ZoMachineArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  machineImageId: pulumi.Input<string>;
  vcpus: pulumi.Input<number>;
  memoryMib: pulumi.Input<number>;
  gpu?: pulumi.Input<ZoMachineGpuArgs>;
  idleStopEnabled?: pulumi.Input<boolean>;
  idleTimeoutSeconds?: pulumi.Input<number>;
  autoWake?: pulumi.Input<boolean>;
  maxRunSeconds?: pulumi.Input<number>;
  region?: pulumi.Input<string>;
  environment?: pulumi.Input<Record<string, pulumi.Input<string>>>;
  desiredState?: pulumi.Input<"running" | "stopped">;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

const machineProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if (olds.machineImageId !== news.machineImageId) replaces.push("machineImageId");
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
      stableStringify(olds.environment || {}) !== stableStringify(news.environment || {});
    return { changes, stables: ["machineId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const idleStopEnabled = inputs.idleStopEnabled ?? true;
    const idleTimeoutSeconds = Number(inputs.idleTimeoutSeconds ?? 600);
    const autoWake = inputs.autoWake ?? true;
    const maxRunSeconds = Number(inputs.maxRunSeconds ?? 14400);

    const created = await client.call("zo.machine.create", {
      workspace_id: workspaceId,
      display_name: inputs.displayName,
      description: inputs.description || "",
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
      ...(inputs.region ? { region: inputs.region } : {}),
      ...(inputs.environment ? { environment: inputs.environment } : {}),
    });
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "machine", created.id, tags);
    }

    if (inputs.desiredState === "stopped") {
      const cur = await client.call("zo.machine.get", { machine_id: created.id });
      await client.call("zo.machine.stop", {
        machine_id: created.id,
        expected_revision: cur.revision,
      });
    }

    return {
      id: created.id,
      outs: {
        ...inputs,
        description: inputs.description || "",
        idleStopEnabled,
        idleTimeoutSeconds,
        autoWake,
        maxRunSeconds,
        desiredState: inputs.desiredState || "running",
        machineId: created.id,
      },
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
        desiredState: cur.state === "stopped" ? "stopped" : "running",
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    let cur = await client.call("zo.machine.get", { machine_id: id });
    await client.call("zo.machine.update", {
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
      ...(news.environment ? { environment: news.environment } : {}),
    });

    cur = await client.call("zo.machine.get", { machine_id: id });
    if (news.desiredState === "stopped" && cur.state === "running") {
      await client.call("zo.machine.stop", {
        machine_id: id,
        expected_revision: cur.revision,
      });
    } else if ((news.desiredState || "running") === "running" && cur.state === "stopped") {
      await client.call("zo.machine.resume", {
        machine_id: id,
        expected_revision: cur.revision,
      });
    }

    return {
      outs: {
        ...news,
        description: news.description || "",
        desiredState: news.desiredState || "running",
        machineId: id,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.machine.get", { machine_id: id });
      if (cur.state === "destroyed") return;
      await client.call("zo.machine.destroy", {
        machine_id: id,
        expected_revision: cur.revision,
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
