import * as pulumi from "@pulumi/pulumi";
import {
  ZoAuthConfig,
  assignTagsSafe,
  getZoClient,
  isNotFoundError,
  normalizeTags,
  sleep,
  stableStringify,
  stripUndefined,
} from "../client";
import { ZoVisibility } from "./machines";

export type ZoMachineImageSource =
  | {
      kind: "registry";
      /** Public Docker Hub linux/amd64 image reference (e.g. `docker.io/library/node:22-bookworm`). */
      ref: pulumi.Input<string>;
      platform?: pulumi.Input<"linux/amd64">;
    }
  | {
      kind: "machine_snapshot";
      /** Running Zo Machine ID whose filesystem will be captured as a reusable image. */
      machineId: pulumi.Input<string>;
      /** Maximum seconds for filesystem capture (1..180, default 180). */
      timeoutSeconds?: pulumi.Input<number>;
    };

export interface ZoMachineImageArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** `protected` (default for snapshots; private to owner) or `workspace` (all workspace members). Fixed at creation. */
  visibility?: pulumi.Input<ZoVisibility>;
  source: pulumi.Input<ZoMachineImageSource>;
  /** For `registry` imports: adopt an existing ready image matching the same `ref` and `visibility`. */
  adoptExisting?: pulumi.Input<boolean>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

const machineImageProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    const oldVis =
      olds.visibility || (olds.source?.kind === "machine_snapshot" ? "protected" : "workspace");
    const newVis =
      news.visibility || (news.source?.kind === "machine_snapshot" ? "protected" : "workspace");
    if (oldVis !== newVis) replaces.push("visibility");
    if (stableStringify(olds.source || null) !== stableStringify(news.source || null)) {
      replaces.push("source");
    }
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: false };
    }

    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "");
    return { changes, stables: ["machineImageId", "sourceDigest"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const source = inputs.source || {};
    const visibility =
      inputs.visibility || (source.kind === "machine_snapshot" ? "protected" : "workspace");

    let image: any = null;

    if (source.kind === "registry") {
      if (inputs.adoptExisting) {
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const listed = await client.call(
            "zo.machine_image.list",
            { workspace_id: workspaceId },
            { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
          );
          const found = (listed?.machine_images || []).find(
            (img: any) =>
              img.status === "ready" &&
              img.properties?.origin === "registry" &&
              img.properties?.source_ref === source.ref &&
              img.visibility === visibility,
          );
          if (found) {
            image = found;
            break;
          }
          cursor = listed?.next_cursor || undefined;
          if (!cursor) break;
        }
      }

      if (!image) {
        image = await client.call("zo.machine_image.import", {
          workspace_id: workspaceId,
          display_name: inputs.displayName,
          description: inputs.description || "",
          visibility,
          source: {
            kind: "registry",
            ref: source.ref,
            platform: source.platform || "linux/amd64",
          },
        });

        for (let attempt = 0; attempt < 90; attempt++) {
          if (image.status === "ready") break;
          if (image.status === "failed" || image.status === "deleted") {
            throw new Error(
              `Machine image import failed (${image.id}): status=${image.status} error_code=${image.error_code || "unknown"}`,
            );
          }
          await sleep(2000);
          image = await client.call("zo.machine_image.get", { machine_image_id: image.id });
        }
        if (image.status !== "ready") {
          throw new Error(`Timed out waiting for machine image ${image.id} to become ready.`);
        }
      }
    } else if (source.kind === "machine_snapshot") {
      const machine = await client.call("zo.machine.get", { machine_id: source.machineId });
      if (machine.state !== "running") {
        throw new Error(
          `Cannot snapshot machine ${source.machineId} in state "${machine.state}". Machine must be running.`,
        );
      }
      image = await client.call("zo.machine.snapshot", {
        machine_id: source.machineId,
        expected_revision: machine.revision,
        timeout_seconds: Number(source.timeoutSeconds ?? 180),
        image: {
          display_name: inputs.displayName,
          description: inputs.description || "",
          visibility,
        },
      });
    } else {
      throw new Error(`Unsupported ZoMachineImage source kind: ${String(source.kind)}`);
    }

    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "machine_image", image.id, tags);
    }

    return {
      id: image.id,
      outs: stripUndefined({
        ...inputs,
        description: inputs.description || "",
        visibility,
        machineImageId: image.id,
        sourceDigest: image.source_digest || "",
        status: image.status || "ready",
        adopted: Boolean(inputs.adoptExisting && source.kind === "registry"),
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.machine_image.get", { machine_image_id: id });
      if (cur.status === "deleted" || cur.deleted_at) return {};
      const refreshed = stripUndefined({
        ...props,
        machineImageId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        visibility: cur.visibility || props?.visibility,
        sourceDigest: cur.source_digest || "",
        status: cur.status,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.machine_image.get", { machine_image_id: id });
    const updated = await client.call("zo.machine_image.update", {
      machine_image_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
    });
    return {
      outs: stripUndefined({
        ...news,
        description: news.description || "",
        machineImageId: id,
        sourceDigest: updated.source_digest || "",
        status: updated.status || "ready",
      }),
    };
  },

  async delete(id, props) {
    // Don't delete shared registry images that were adopted rather than created fresh.
    if (props.adopted) return;
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.machine_image.get", { machine_image_id: id });
      if (cur.status === "deleted" || cur.deleted_at) return;
      await client.call("zo.machine_image.delete", {
        machine_image_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoMachineImage extends pulumi.dynamic.Resource {
  declare public readonly machineImageId: pulumi.Output<string>;
  declare public readonly sourceDigest: pulumi.Output<string>;
  declare public readonly status: pulumi.Output<string>;

  constructor(name: string, args: ZoMachineImageArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      machineImageProvider,
      name,
      { machineImageId: undefined, sourceDigest: undefined, status: undefined, ...args },
      opts,
      "zo",
      "MachineImage",
    );
  }
}
