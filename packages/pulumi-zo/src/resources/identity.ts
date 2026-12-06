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
  /** Target resource ID. Optional when `scopeType` is `"workspace"` (defaults to the active workspace ID). */
  scopeId?: pulumi.Input<string>;
  policyIds?: pulumi.Input<pulumi.Input<string>[]>;
  roleIds?: pulumi.Input<pulumi.Input<string>[]>;
  boundaryPolicyIds?: pulumi.Input<pulumi.Input<string>[]>;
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
    const oldScopeId = olds.scopeId ?? olds.resolvedScopeId;
    const newScopeId = news.scopeId ?? (news.scopeType === "workspace" ? oldScopeId : undefined);
    if (oldScopeId !== newScopeId) replaces.push("scopeId");
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: true };
    }

    const oldPolicies = [...(olds.policyIds || [])].sort();
    const newPolicies = [...(news.policyIds || [])].sort();
    const oldRoles = [...(olds.roleIds || [])].sort();
    const newRoles = [...(news.roleIds || [])].sort();
    const oldBoundaries = [...(olds.boundaryPolicyIds || [])].sort();
    const newBoundaries = [...(news.boundaryPolicyIds || [])].sort();
    const changes =
      stableStringify(oldPolicies) !== stableStringify(newPolicies) ||
      stableStringify(oldRoles) !== stableStringify(newRoles) ||
      stableStringify(oldBoundaries) !== stableStringify(newBoundaries) ||
      (olds.activation || "principal") !== (news.activation || "principal") ||
      (olds.expiresAt || null) !== (news.expiresAt || null);
    return { changes };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const scopeId = inputs.scopeId || (inputs.scopeType === "workspace" ? workspaceId : "");
    if (!scopeId) {
      throw new Error(`ZoGrant requires scopeId when scopeType is "${inputs.scopeType}".`);
    }
    const payload: Record<string, unknown> = {
      assignee: { type: inputs.assigneeType, id: inputs.assigneeId },
      scope: { type: inputs.scopeType, id: scopeId },
      ...(inputs.policyIds ? { policy_ids: [...inputs.policyIds].sort() } : {}),
      ...(inputs.roleIds ? { role_ids: [...inputs.roleIds].sort() } : {}),
      ...(inputs.boundaryPolicyIds
        ? { boundary_policy_ids: [...inputs.boundaryPolicyIds].sort() }
        : {}),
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
        resolvedScopeId: scopeId,
        ...(inputs.policyIds ? { policyIds: [...inputs.policyIds].sort() } : {}),
        ...(inputs.roleIds ? { roleIds: [...inputs.roleIds].sort() } : {}),
        ...(inputs.boundaryPolicyIds
          ? { boundaryPolicyIds: [...inputs.boundaryPolicyIds].sort() }
          : {}),
        grantId,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.grant.get", { grant_id: id });
      if (cur?.revoked_at) return {};
      const resolvedScopeId = cur.scope?.id || props?.resolvedScopeId || props?.scopeId;
      const refreshed = stripUndefined({
        ...props,
        grantId: cur.id,
        assigneeType: cur.assignee?.type || props?.assigneeType,
        assigneeId: cur.assignee?.id || props?.assigneeId,
        scopeType: cur.scope?.type || props?.scopeType,
        ...(props?.scopeId !== undefined ? { scopeId: resolvedScopeId } : {}),
        resolvedScopeId,
        ...(Array.isArray(cur.policy_ids) && cur.policy_ids.length > 0
          ? { policyIds: [...cur.policy_ids].sort() }
          : {}),
        ...(Array.isArray(cur.role_ids) && cur.role_ids.length > 0
          ? { roleIds: [...cur.role_ids].sort() }
          : {}),
        ...(Array.isArray(cur.boundary_policy_ids) && cur.boundary_policy_ids.length > 0
          ? { boundaryPolicyIds: [...cur.boundary_policy_ids].sort() }
          : {}),
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client, workspaceId } = await getZoClient(news.auth);
    const scopeId =
      news.scopeId || (news.scopeType === "workspace" ? olds.resolvedScopeId || workspaceId : "");
    if (!scopeId) {
      throw new Error(`ZoGrant requires scopeId when scopeType is "${news.scopeType}".`);
    }
    const cur = await client.call("zo.grant.get", { grant_id: id });
    await client.call("zo.grant.update", {
      grant_id: id,
      expected_revision: cur.revision,
      assignee: { type: news.assigneeType, id: news.assigneeId },
      scope: { type: news.scopeType, id: scopeId },
      ...(news.policyIds ? { policy_ids: [...news.policyIds].sort() } : {}),
      ...(news.roleIds ? { role_ids: [...news.roleIds].sort() } : {}),
      ...(news.boundaryPolicyIds
        ? { boundary_policy_ids: [...news.boundaryPolicyIds].sort() }
        : {}),
      ...(news.activation ? { activation: news.activation } : {}),
      ...(news.expiresAt !== undefined ? { expires_at: news.expiresAt } : {}),
    });
    return {
      outs: stripUndefined({
        ...news,
        resolvedScopeId: scopeId,
        ...(news.policyIds ? { policyIds: [...news.policyIds].sort() } : {}),
        ...(news.roleIds ? { roleIds: [...news.roleIds].sort() } : {}),
        ...(news.boundaryPolicyIds
          ? { boundaryPolicyIds: [...news.boundaryPolicyIds].sort() }
          : {}),
        grantId: id,
      }),
    };
  },

  async delete(id, props) {
    const { client, workspaceId } = await getZoClient(props.auth);
    const scopeId =
      props.resolvedScopeId || props.scopeId || (props.scopeType === "workspace" ? workspaceId : "");
    try {
      const cur = await client.call("zo.grant.get", { grant_id: id });
      if (cur?.revoked_at) return;
      await client.call("zo.grant.revoke", {
        grant_id: id,
        scope: { type: props.scopeType, id: scopeId },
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
 * Resolve the active Zo workspace ID from `ZoAuthConfig` / `zo context show`.
 */
export function resolveWorkspaceId(auth?: pulumi.Input<ZoAuthConfig>): pulumi.Output<string> {
  return pulumi.output(auth).apply(async (resolvedAuth) => {
    const { workspaceId } = await getZoClient(resolvedAuth);
    return workspaceId;
  });
}

/**
 * Look up the built-in `"Workspace members"` group ID for the target Zo workspace.
 * Useful when pairing `visibility: "protected"` personal resources or Cedar `forbid`
 * ceilings with workspace-wide group scope.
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

/**
 * Look up the built-in `"Workspace owners"` group ID for the target Zo workspace.
 * Useful when exempting workspace owners in Cedar `forbid` compartment policies so
 * operators retain administration and teardown authority.
 */
export function resolveWorkspaceOwnersGroupId(
  auth?: pulumi.Input<ZoAuthConfig>,
): pulumi.Output<string> {
  return pulumi.output(auth).apply(async (resolvedAuth) => {
    const { client, workspaceId } = await getZoClient(resolvedAuth);
    const listed = await client.call("zo.group.list", { workspace_id: workspaceId });
    const groups: any[] = listed?.resources || listed?.groups || listed?.items || [];
    const owners = groups.find(
      (g: any) => String(g?.display_name || "").toLowerCase() === "workspace owners",
    );
    if (!owners?.id) {
      throw new Error(
        `Could not find built-in "Workspace owners" group in workspace ${workspaceId}.`,
      );
    }
    return String(owners.id);
  });
}

/* ========================================================================== *
 * ZoGroup
 * ========================================================================== */

export interface ZoGroupArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  name: pulumi.Input<string>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

const groupProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    return {
      changes: olds.name !== news.name,
      stables: ["groupId"],
    };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);

    let grp: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call("zo.group.list", { workspace_id: workspaceId });
      const groups: any[] = listed?.resources || listed?.groups || listed?.items || [];
      grp = groups.find((g: any) => (g.display_name || g.name) === inputs.name);
    }

    if (!grp) {
      grp = await client.call("zo.group.create", {
        workspace_id: workspaceId,
        name: inputs.name,
      });
    }

    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "group", grp.id, tags);
    }

    return {
      id: grp.id,
      outs: stripUndefined({ ...inputs, groupId: grp.id }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.group.get", { group_id: id });
      return {
        id: cur.id,
        props: stripUndefined({
          ...props,
          name: cur.display_name || cur.name || props?.name,
          groupId: cur.id,
        }),
      };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.group.get", { group_id: id });
    await client.call("zo.group.update", {
      group_id: id,
      expected_revision: cur.revision,
      name: news.name,
    });
    return {
      outs: stripUndefined({ ...news, groupId: id }),
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const cur = await client.call("zo.group.get", { group_id: id });
        await client.call("zo.group.delete", {
          group_id: id,
          expected_revision: cur.revision,
        });
        return;
      } catch (err: any) {
        if (isNotFoundError(err)) return;
        const code = String(err?.code || "");
        if ((code === "conflict" || Number(err?.httpStatus || 0) === 409) && attempt < 7) {
          await sleep(150 * (attempt + 1) + Math.floor(Math.random() * 200));
          continue;
        }
        throw err;
      }
    }
  },
};

export class ZoGroup extends pulumi.dynamic.Resource {
  declare public readonly groupId: pulumi.Output<string>;

  constructor(name: string, args: ZoGroupArgs, opts?: pulumi.CustomResourceOptions) {
    super(groupProvider, name, { groupId: undefined, ...args }, opts, "zo", "Group");
  }
}

/* ========================================================================== *
 * ZoGroupMember
 * ========================================================================== */

export type ZoGroupMemberType =
  | "user"
  | "service_account"
  | "agent"
  | "function"
  | "workflow"
  | "machine";

export interface ZoGroupMemberArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  groupId: pulumi.Input<string>;
  memberType: pulumi.Input<ZoGroupMemberType>;
  memberId: pulumi.Input<string>;
}

const groupMemberProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if (olds.groupId !== news.groupId) replaces.push("groupId");
    if (olds.memberType !== news.memberType) replaces.push("memberType");
    if (olds.memberId !== news.memberId) replaces.push("memberId");
    return {
      changes: replaces.length > 0,
      replaces,
      deleteBeforeReplace: replaces.length > 0,
    };
  },

  async create(inputs) {
    const { client } = await getZoClient(inputs.auth);
    const id = `${inputs.groupId}:${inputs.memberType}:${inputs.memberId}`;
    for (let attempt = 0; attempt < 10; attempt++) {
      const cur = await client.call("zo.group.get", { group_id: inputs.groupId });
      try {
        await client.call("zo.group.add_member", {
          group_id: inputs.groupId,
          expected_revision: cur.revision,
          member: { type: inputs.memberType, id: inputs.memberId },
        });
        return { id, outs: stripUndefined({ ...inputs }) };
      } catch (err: any) {
        const code = String(err?.code || "");
        const msg = String(err?.message || "");
        if (/already.*member|duplicate/i.test(msg)) {
          return { id, outs: stripUndefined({ ...inputs }) };
        }
        if ((code === "conflict" || Number(err?.httpStatus || 0) === 409) && attempt < 9) {
          await sleep(150 * (attempt + 1) + Math.floor(Math.random() * 250));
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Timed out adding ${inputs.memberType}:${inputs.memberId} to group ${inputs.groupId}`);
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const listed = await client.call("zo.group.list_members", { group_id: props.groupId });
      const members: any[] = listed?.members || listed?.resources || listed?.items || [];
      const found = members.some((m: any) => {
        const ref = m?.member || m;
        return ref?.type === props.memberType && ref?.id === props.memberId;
      });
      if (!found) return {};
      return { id, props: stripUndefined({ ...props }) };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async delete(_id, props) {
    const { client } = await getZoClient(props.auth);
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        const cur = await client.call("zo.group.get", { group_id: props.groupId });
        await client.call("zo.group.remove_member", {
          group_id: props.groupId,
          expected_revision: cur.revision,
          member: { type: props.memberType, id: props.memberId },
        });
        return;
      } catch (err: any) {
        if (isNotFoundError(err) || /not a member/i.test(String(err?.message || ""))) return;
        const code = String(err?.code || "");
        if ((code === "conflict" || Number(err?.httpStatus || 0) === 409) && attempt < 9) {
          await sleep(150 * (attempt + 1) + Math.floor(Math.random() * 250));
          continue;
        }
        throw err;
      }
    }
  },
};

export class ZoGroupMember extends pulumi.dynamic.Resource {
  constructor(name: string, args: ZoGroupMemberArgs, opts?: pulumi.CustomResourceOptions) {
    super(groupMemberProvider, name, { ...args }, opts, "zo", "GroupMember");
  }
}

/* ========================================================================== *
 * ZoPolicy (custom Cedar permit / forbid policy)
 * ========================================================================== */

export interface ZoPolicyArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  /** Full Cedar policy source text containing `@id("<templateId>")` annotations. */
  cedarText: pulumi.Input<string>;
  /** Template IDs declared inside `cedarText`. */
  templateIds: pulumi.Input<pulumi.Input<string>[]>;
  /** Optional approval profile IDs referenced by `@approval(...)` annotations. */
  approvalProfileIds?: pulumi.Input<pulumi.Input<string>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

const policyProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const oldTpl = [...(olds.templateIds || [])].sort();
    const newTpl = [...(news.templateIds || [])].sort();
    const oldApp = [...(olds.approvalProfileIds || [])].sort();
    const newApp = [...(news.approvalProfileIds || [])].sort();
    const changes =
      String(olds.cedarText || "").trim() !== String(news.cedarText || "").trim() ||
      stableStringify(oldTpl) !== stableStringify(newTpl) ||
      stableStringify(oldApp) !== stableStringify(newApp);
    return { changes, stables: ["policyId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const cedarText = String(inputs.cedarText).trim();
    const templateIds = [...inputs.templateIds].sort();
    const res = await client.call("zo.policy.create", {
      workspace_id: workspaceId,
      cedar_text: cedarText,
      template_ids: templateIds,
      ...(inputs.approvalProfileIds && inputs.approvalProfileIds.length > 0
        ? { approval_profile_ids: [...inputs.approvalProfileIds].sort() }
        : {}),
    });
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "policy", res.id, tags);
    }
    return {
      id: res.id,
      outs: stripUndefined({
        ...inputs,
        cedarText,
        templateIds,
        ...(inputs.approvalProfileIds && inputs.approvalProfileIds.length > 0
          ? { approvalProfileIds: [...inputs.approvalProfileIds].sort() }
          : {}),
        policyId: res.id,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.policy.get", { policy_id: id });
      return {
        id: cur.id,
        props: stripUndefined({
          ...props,
          cedarText: String(cur.cedar_text || props?.cedarText || "").trim(),
          ...(Array.isArray(cur.template_ids) && cur.template_ids.length > 0
            ? { templateIds: [...cur.template_ids].sort() }
            : {}),
          ...(Array.isArray(cur.approval_profile_ids) && cur.approval_profile_ids.length > 0
            ? { approvalProfileIds: [...cur.approval_profile_ids].sort() }
            : {}),
          policyId: cur.id,
        }),
      };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.policy.get", { policy_id: id });
    const cedarText = String(news.cedarText).trim();
    const templateIds = [...news.templateIds].sort();
    await client.call("zo.policy.update", {
      policy_id: id,
      expected_revision: cur.revision,
      cedar_text: cedarText,
      template_ids: templateIds,
      ...(news.approvalProfileIds && news.approvalProfileIds.length > 0
        ? { approval_profile_ids: [...news.approvalProfileIds].sort() }
        : {}),
    });
    return {
      outs: stripUndefined({
        ...news,
        cedarText,
        templateIds,
        ...(news.approvalProfileIds && news.approvalProfileIds.length > 0
          ? { approvalProfileIds: [...news.approvalProfileIds].sort() }
          : {}),
        policyId: id,
      }),
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        const cur = await client.call("zo.policy.get", { policy_id: id });
        await client.call("zo.policy.delete", {
          policy_id: id,
          expected_revision: cur.revision,
        });
        return;
      } catch (err: any) {
        if (isNotFoundError(err)) return;
        const code = String(err?.code || "");
        if ((code === "conflict" || Number(err?.httpStatus || 0) === 409) && attempt < 5) {
          await sleep(250 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  },
};

export class ZoPolicy extends pulumi.dynamic.Resource {
  declare public readonly policyId: pulumi.Output<string>;

  constructor(name: string, args: ZoPolicyArgs, opts?: pulumi.CustomResourceOptions) {
    super(policyProvider, name, { policyId: undefined, ...args }, opts, "zo", "Policy");
  }
}
