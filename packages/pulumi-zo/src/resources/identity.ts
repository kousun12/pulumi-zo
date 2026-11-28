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

export interface ZoServiceAccountArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  name: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

const serviceAccountProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const nameChanged = olds.name !== news.name;
    return {
      changes: nameChanged,
      replaces: nameChanged ? ["name"] : [],
      deleteBeforeReplace: nameChanged,
    };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);

    let sa: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.service_account.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      sa = (listed?.service_accounts || listed?.items || []).find(
        (x: any) => x.name === inputs.name || x.display_name === inputs.name,
      );
    }

    if (!sa) {
      sa = await client.call("zo.service_account.create", {
        workspace_id: workspaceId,
        name: inputs.name,
        description: inputs.description || "",
      });
    }

    return {
      id: sa.id,
      outs: { ...inputs, description: inputs.description || "", serviceAccountId: sa.id },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.service_account.get", { service_account_id: id });
      const refreshed = stripUndefined({
        ...props,
        name: cur.name || cur.display_name || props?.name,
        description: cur.description || "",
        serviceAccountId: cur.id,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      await client.call("zo.service_account.delete", { service_account_id: id });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoServiceAccount extends pulumi.dynamic.Resource {
  declare public readonly serviceAccountId: pulumi.Output<string>;

  constructor(name: string, args: ZoServiceAccountArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      serviceAccountProvider,
      name,
      { serviceAccountId: undefined, ...args },
      opts,
      "zo",
      "ServiceAccount",
    );
  }
}

export type ZoGrantAssigneeType =
  | "function"
  | "workflow"
  | "agent"
  | "service_account"
  | "machine"
  | "user"
  | "group";

export type ZoGrantScopeType =
  | "workspace"
  | "database"
  | "folder"
  | "file"
  | "function"
  | "workflow"
  | "agent"
  | "schedule"
  | "event"
  | "machine"
  | "machine_image"
  | "connection"
  | "website";

export interface ZoGrantArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  assigneeType: pulumi.Input<ZoGrantAssigneeType>;
  assigneeId: pulumi.Input<string>;
  scopeType: pulumi.Input<ZoGrantScopeType>;
  scopeId: pulumi.Input<string>;
  policyIds?: pulumi.Input<pulumi.Input<string>[]>;
  roleIds?: pulumi.Input<pulumi.Input<string>[]>;
  activation?: pulumi.Input<"principal" | "credential">;
  expiresAt?: pulumi.Input<string>;
  /** Personal connection IDs acknowledged when granting use access to a non-owner principal or workspace-visible machine. */
  acknowledgeBoundAccounts?: pulumi.Input<pulumi.Input<string>[]>;
}

const grantProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if (olds.assigneeType !== news.assigneeType) replaces.push("assigneeType");
    if (olds.assigneeId !== news.assigneeId) replaces.push("assigneeId");
    if (olds.scopeType !== news.scopeType) replaces.push("scopeType");
    if (olds.scopeId !== news.scopeId) replaces.push("scopeId");
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: true };
    }

    const oldPolicies = [...(olds.policyIds || [])].sort();
    const newPolicies = [...(news.policyIds || [])].sort();
    const oldRoles = [...(olds.roleIds || [])].sort();
    const newRoles = [...(news.roleIds || [])].sort();
    const changes =
      stableStringify(oldPolicies) !== stableStringify(newPolicies) ||
      stableStringify(oldRoles) !== stableStringify(newRoles) ||
      (olds.activation || "principal") !== (news.activation || "principal") ||
      (olds.expiresAt || null) !== (news.expiresAt || null);
    return { changes };
  },

  async create(inputs) {
    const { client } = await getZoClient(inputs.auth);
    const payload: Record<string, unknown> = {
      assignee: { type: inputs.assigneeType, id: inputs.assigneeId },
      scope: { type: inputs.scopeType, id: inputs.scopeId },
      ...(inputs.policyIds ? { policy_ids: [...inputs.policyIds].sort() } : {}),
      ...(inputs.roleIds ? { role_ids: [...inputs.roleIds].sort() } : {}),
      ...(inputs.activation ? { activation: inputs.activation } : {}),
      ...(inputs.expiresAt ? { expires_at: inputs.expiresAt } : {}),
      ...(inputs.acknowledgeBoundAccounts && inputs.acknowledgeBoundAccounts.length > 0
        ? { acknowledge_bound_accounts: [...inputs.acknowledgeBoundAccounts] }
        : {}),
    };
    const res = await client.call("zo.grant.create", payload);
    const grantId: string = res.id;
    return {
      id: grantId,
      outs: stripUndefined({
        ...inputs,
        ...(inputs.policyIds ? { policyIds: [...inputs.policyIds].sort() } : {}),
        ...(inputs.roleIds ? { roleIds: [...inputs.roleIds].sort() } : {}),
        grantId,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.grant.get", { grant_id: id });
      if (cur?.revoked_at) return {};
      const refreshed = stripUndefined({
        ...props,
        grantId: cur.id,
        assigneeType: cur.assignee?.type || props?.assigneeType,
        assigneeId: cur.assignee?.id || props?.assigneeId,
        scopeType: cur.scope?.type || props?.scopeType,
        scopeId: cur.scope?.id || props?.scopeId,
        ...(Array.isArray(cur.policy_ids) && cur.policy_ids.length > 0
          ? { policyIds: [...cur.policy_ids].sort() }
          : {}),
        ...(Array.isArray(cur.role_ids) && cur.role_ids.length > 0
          ? { roleIds: [...cur.role_ids].sort() }
          : {}),
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.grant.get", { grant_id: id });
    await client.call("zo.grant.update", {
      grant_id: id,
      expected_revision: cur.revision,
      assignee: { type: news.assigneeType, id: news.assigneeId },
      scope: { type: news.scopeType, id: news.scopeId },
      ...(news.policyIds ? { policy_ids: [...news.policyIds].sort() } : {}),
      ...(news.roleIds ? { role_ids: [...news.roleIds].sort() } : {}),
      ...(news.activation ? { activation: news.activation } : {}),
      ...(news.expiresAt !== undefined ? { expires_at: news.expiresAt } : {}),
    });
    return {
      outs: stripUndefined({
        ...news,
        ...(news.policyIds ? { policyIds: [...news.policyIds].sort() } : {}),
        ...(news.roleIds ? { roleIds: [...news.roleIds].sort() } : {}),
        grantId: id,
      }),
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.grant.get", { grant_id: id });
      if (cur?.revoked_at) return;
      await client.call("zo.grant.revoke", {
        grant_id: id,
        scope: { type: props.scopeType, id: props.scopeId },
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoGrant extends pulumi.dynamic.Resource {
  declare public readonly grantId: pulumi.Output<string>;

  constructor(name: string, args: ZoGrantArgs, opts?: pulumi.CustomResourceOptions) {
    super(grantProvider, name, { grantId: undefined, ...args }, opts, "zo", "Grant");
  }
}

/**
 * Look up the built-in `"Workspace members"` group ID for the target Zo workspace.
 * Useful when pairing `visibility: "protected"` personal resources with narrow
 * workspace-wide `*_view` discovery grants.
 */
export function resolveWorkspaceMembersGroupId(
  auth?: pulumi.Input<ZoAuthConfig>,
): pulumi.Output<string> {
  return pulumi.output(auth).apply(async (resolvedAuth) => {
    const { client, workspaceId } = await getZoClient(resolvedAuth);
    const listed = await client.call("zo.group.list", { workspace_id: workspaceId });
    const groups: any[] = listed?.resources || listed?.groups || listed?.items || [];
    const members = groups.find(
      (g: any) => String(g?.display_name || "").toLowerCase() === "workspace members",
    );
    if (!members?.id) {
      throw new Error(
        `Could not find built-in "Workspace members" group in workspace ${workspaceId}. Pass workspaceMembersGroupId explicitly.`,
      );
    }
    return String(members.id);
  });
}
