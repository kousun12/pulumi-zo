import * as pulumi from "@pulumi/pulumi";
import {
  ZoAuthConfig,
  assignTagsSafe,
  getZoClient,
  isNotFoundError,
  normalizeTags,
  sha256Hex,
  stableStringify,
  stripUndefined,
} from "../client";
import { ZoVisibility } from "./machines";

export interface ZoConnectionArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Defaults to `protected` so credentials stay private to the owner unless explicitly shared. Fixed at creation. */
  visibility?: pulumi.Input<ZoVisibility>;
  /** Service hostname (e.g. `github.com`, `api.openai.com`) used for UI branding on `values` connections. */
  domain?: pulumi.Input<string>;
  /** Secret named values stored sealed in Zo's vault (mutually exclusive with `definitionId`). Pass as Pulumi secrets. */
  values?: pulumi.Input<Record<string, pulumi.Input<string>>>;
  /** Published connection definition ID (mutually exclusive with `values`). */
  definitionId?: pulumi.Input<string>;
  /** Published connection definition version (required with `definitionId`). */
  definitionVersion?: pulumi.Input<number>;
  /** Non-secret configuration matching the published definition schema (required with `definitionId`). */
  configuration?: pulumi.Input<Record<string, unknown>>;
  /** Plain-string environment variables delivered alongside the connection's credentials. */
  environment?: pulumi.Input<Record<string, pulumi.Input<string>>>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

function digestValues(values?: Record<string, string>): string {
  if (!values || Object.keys(values).length === 0) return "";
  return sha256Hex(stableStringify(values));
}

const connectionProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if ((olds.visibility || "protected") !== (news.visibility || "protected")) {
      replaces.push("visibility");
    }
    if ((olds.definitionId || null) !== (news.definitionId || null)) {
      replaces.push("definitionId");
    }
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: true };
    }

    const oldDigest = olds.valuesDigest || digestValues(olds.values);
    const newDigest = digestValues(news.values);
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      (olds.domain || null) !== (news.domain || null) ||
      (olds.definitionVersion || null) !== (news.definitionVersion || null) ||
      stableStringify(olds.configuration || null) !== stableStringify(news.configuration || null) ||
      stableStringify(olds.environment || {}) !== stableStringify(news.environment || {}) ||
      oldDigest !== newDigest;
    return { changes, stables: ["connectionId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const visibility = inputs.visibility || "protected";

    const payload: Record<string, unknown> = {
      workspace_id: workspaceId,
      display_name: inputs.displayName,
      description: inputs.description || "",
      visibility,
      ...(inputs.domain ? { domain: inputs.domain } : {}),
      ...(inputs.values ? { values: inputs.values } : {}),
      ...(inputs.definitionId ? { definition_id: inputs.definitionId } : {}),
      ...(inputs.definitionVersion !== undefined
        ? { definition_version: Number(inputs.definitionVersion) }
        : {}),
      ...(inputs.configuration !== undefined ? { configuration: inputs.configuration } : {}),
      ...(inputs.environment ? { environment: inputs.environment } : {}),
    };

    const created = await client.call("zo.connection.create", payload);
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "connection", created.id, tags);
    }

    return {
      id: created.id,
      outs: stripUndefined({
        ...inputs,
        description: inputs.description || "",
        visibility,
        connectionId: created.id,
        resolvedDefinitionId: created.definition_id,
        status: created.status,
        valuesDigest: digestValues(inputs.values),
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.connection.get", { connection_id: id });
      if (cur.status === "deleted") return {};
      const refreshed = stripUndefined({
        ...props,
        connectionId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        visibility: cur.visibility || props?.visibility || "protected",
        resolvedDefinitionId: cur.definition_id,
        status: cur.status,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.connection.get", { connection_id: id });

    const payload: Record<string, unknown> = {
      connection_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
      ...(news.environment !== undefined ? { environment: news.environment } : {}),
      ...(news.domain !== undefined ? { domain: news.domain } : {}),
      ...(news.configuration !== undefined ? { configuration: news.configuration } : {}),
      ...(news.definitionVersion !== undefined
        ? { definition_version: Number(news.definitionVersion) }
        : {}),
    };

    const oldDigest = olds.valuesDigest || digestValues(olds.values);
    const newDigest = digestValues(news.values);
    if (news.values && oldDigest !== newDigest) {
      const merged: Record<string, string | null> = { ...news.values };
      for (const oldKey of Object.keys(olds.values || {})) {
        if (!(oldKey in news.values)) merged[oldKey] = null;
      }
      payload.values = merged;
    }

    const updated = await client.call("zo.connection.update", payload);
    return {
      outs: stripUndefined({
        ...news,
        description: news.description || "",
        visibility: news.visibility || "protected",
        connectionId: id,
        resolvedDefinitionId: updated.definition_id || cur.definition_id,
        status: updated.status || cur.status,
        valuesDigest: newDigest,
      }),
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.connection.get", { connection_id: id });
      if (cur.status === "deleted") return;
      await client.call("zo.connection.delete", {
        connection_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoConnection extends pulumi.dynamic.Resource {
  declare public readonly connectionId: pulumi.Output<string>;
  declare public readonly resolvedDefinitionId: pulumi.Output<string>;
  declare public readonly status: pulumi.Output<string>;

  constructor(name: string, args: ZoConnectionArgs, opts?: pulumi.CustomResourceOptions) {
    const mergedOpts: pulumi.CustomResourceOptions = {
      ...opts,
      additionalSecretOutputs: Array.from(
        new Set([...(opts?.additionalSecretOutputs || []), "values"]),
      ),
    };
    super(
      connectionProvider,
      name,
      {
        connectionId: undefined,
        resolvedDefinitionId: undefined,
        status: undefined,
        valuesDigest: undefined,
        ...args,
        ...(args.values ? { values: pulumi.secret(args.values) } : {}),
      },
      mergedOpts,
      "zo",
      "Connection",
    );
  }
}
