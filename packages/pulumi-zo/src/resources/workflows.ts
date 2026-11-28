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

export interface ZoWorkflowGrantSpec {
  scopeType: "function" | "agent" | "database" | "folder" | "file" | "workspace" | "workflow";
  scopeId: string;
  policyIds: string[];
}

export interface ZoWorkflowArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Zo Workflow definition object (`{ version: 1, inputs, steps, output, ... }`). */
  definition: pulumi.Input<Record<string, unknown>>;
  /**
   * Automatically grant least-privilege `use` permissions from this workflow to every
   * Function and Agent referenced in `definition.steps` before calling `zo.workflow.publish`,
   * and revoke them on delete (default: `true`).
   */
  autoGrantStepTargets?: pulumi.Input<boolean>;
  /** Optional additional grants scoped to this workflow before publish. */
  grants?: pulumi.Input<pulumi.Input<ZoWorkflowGrantSpec>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

interface ManagedGrantRecord {
  grantId: string;
  scopeType: string;
  scopeId: string;
}

function collectWorkflowGrants(
  definition: Record<string, any>,
  autoGrant: boolean,
  extraGrants?: ZoWorkflowGrantSpec[],
): ZoWorkflowGrantSpec[] {
  const byKey = new Map<string, Set<string>>();
  const add = (scopeType: ZoWorkflowGrantSpec["scopeType"], scopeId: string, policies: string[]) => {
    if (!scopeId) return;
    const key = `${scopeType}:${scopeId}`;
    let set = byKey.get(key);
    if (!set) {
      set = new Set<string>();
      byKey.set(key, set);
    }
    for (const p of policies) set.add(p);
  };

  if (autoGrant && Array.isArray(definition?.steps)) {
    for (const step of definition.steps) {
      const call = step?.call;
      if (call && typeof call === "object") {
        if (typeof call.function === "string") {
          add("function", call.function, ["policy_zo_functions_use"]);
        }
        if (typeof call.agent === "string") {
          add("agent", call.agent, ["policy_zo_agents_read", "policy_zo_agents_use"]);
        }
        if (typeof call.workflow === "string") {
          add("workflow", call.workflow, ["policy_zo_workflows_read", "policy_zo_workflows_use"]);
        }
      }
    }
  }

  for (const g of extraGrants || []) {
    add(g.scopeType, g.scopeId, g.policyIds || []);
  }

  const out: ZoWorkflowGrantSpec[] = [];
  for (const [key, policies] of byKey.entries()) {
    const [scopeType, scopeId] = key.split(":", 2);
    out.push({
      scopeType: scopeType as ZoWorkflowGrantSpec["scopeType"],
      scopeId,
      policyIds: Array.from(policies).sort(),
    });
  }
  return out.sort((a, b) => `${a.scopeType}:${a.scopeId}`.localeCompare(`${b.scopeType}:${b.scopeId}`));
}

async function ensureWorkflowGrants(
  client: any,
  workflowId: string,
  desired: ZoWorkflowGrantSpec[],
  previous: ManagedGrantRecord[],
): Promise<ManagedGrantRecord[]> {
  const prevByScope = new Map<string, ManagedGrantRecord>();
  for (const rec of previous || []) {
    prevByScope.set(`${rec.scopeType}:${rec.scopeId}`, rec);
  }
  const desiredKeys = new Set<string>();
  const next: ManagedGrantRecord[] = [];

  for (const spec of desired) {
    const key = `${spec.scopeType}:${spec.scopeId}`;
    desiredKeys.add(key);
    const prev = prevByScope.get(key);
    if (prev) {
      try {
        const cur = await client.call("zo.grant.get", { grant_id: prev.grantId });
        if (!cur?.revoked_at) {
          await client.call("zo.grant.update", {
            grant_id: prev.grantId,
            expected_revision: cur.revision,
            assignee: { type: "workflow", id: workflowId },
            scope: { type: spec.scopeType, id: spec.scopeId },
            policy_ids: spec.policyIds,
          });
          next.push(prev);
          continue;
        }
      } catch {
        // Recreate below if missing
      }
    }

    const created = await client.call("zo.grant.create", {
      assignee: { type: "workflow", id: workflowId },
      scope: { type: spec.scopeType, id: spec.scopeId },
      policy_ids: spec.policyIds,
    });
    next.push({
      grantId: created.id,
      scopeType: spec.scopeType,
      scopeId: spec.scopeId,
    });
  }

  // Revoke any managed grants no longer referenced
  for (const rec of previous || []) {
    const key = `${rec.scopeType}:${rec.scopeId}`;
    if (!desiredKeys.has(key)) {
      try {
        const cur = await client.call("zo.grant.get", { grant_id: rec.grantId });
        if (!cur?.revoked_at) {
          await client.call("zo.grant.revoke", {
            grant_id: rec.grantId,
            scope: { type: rec.scopeType, id: rec.scopeId },
            expected_revision: cur.revision,
          });
        }
      } catch {
        // Ignore if already revoked
      }
    }
  }

  return next;
}

async function publishAndActivateWorkflow(
  client: any,
  workflowId: string,
  definition: Record<string, unknown>,
): Promise<string> {
  let cur = await client.call("zo.workflow.get", { workflow_id: workflowId });
  const pub = await client.call("zo.workflow.publish", {
    workflow_id: workflowId,
    expected_revision: cur.revision,
    definition,
  });
  const revId: string = pub.revision_id;
  if (pub.status !== "ready") {
    let ready = false;
    for (let i = 0; i < 90; i++) {
      const r = await client.call("zo.workflow.revision.get", {
        workflow_id: workflowId,
        revision_id: revId,
      });
      if (r.status === "ready") {
        ready = true;
        break;
      }
      if (r.status === "failed" || r.status === "retired") {
        throw new Error(`Workflow revision ${revId} ${r.status}: ${JSON.stringify(r)}`);
      }
      await sleep(2000);
    }
    if (!ready) throw new Error(`Timed out waiting for workflow revision ${revId}`);
  }
  cur = await client.call("zo.workflow.get", { workflow_id: workflowId });
  await client.call("zo.workflow.activate", {
    workflow_id: workflowId,
    expected_revision: cur.revision,
    revision_id: revId,
  });
  return revId;
}

const workflowProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const oldGrants = collectWorkflowGrants(
      olds.definition,
      olds.autoGrantStepTargets !== false,
      olds.grants,
    );
    const newGrants = collectWorkflowGrants(
      news.definition,
      news.autoGrantStepTargets !== false,
      news.grants,
    );
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      stableStringify(olds.definition) !== stableStringify(news.definition) ||
      stableStringify(oldGrants) !== stableStringify(newGrants);
    return { changes, stables: ["workflowId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);

    let wf: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.workflow.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      wf = (listed?.workflows || listed?.items || []).find(
        (w: any) => w.display_name === inputs.displayName,
      );
    }

    if (!wf) {
      wf = await client.call("zo.workflow.create", {
        workspace_id: workspaceId,
        display_name: inputs.displayName,
        description: inputs.description || "",
      });
    }

    await assignTagsSafe(client, workspaceId, "workflow", wf.id, tags);

    const desiredGrants = collectWorkflowGrants(
      inputs.definition,
      inputs.autoGrantStepTargets !== false,
      inputs.grants,
    );
    const managedGrants = await ensureWorkflowGrants(client, wf.id, desiredGrants, []);

    const activeRevisionId = await publishAndActivateWorkflow(client, wf.id, inputs.definition);
    return {
      id: wf.id,
      outs: {
        ...inputs,
        description: inputs.description || "",
        workflowId: wf.id,
        activeRevisionId,
        managedGrants,
      },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.workflow.get", { workflow_id: id });
      const refreshed = stripUndefined({
        ...props,
        workflowId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        activeRevisionId: cur.active_revision_id || props?.activeRevisionId,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client } = await getZoClient(news.auth);
    if (
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "")
    ) {
      const cur = await client.call("zo.workflow.get", { workflow_id: id });
      await client.call("zo.workflow.update", {
        workflow_id: id,
        expected_revision: cur.revision,
        display_name: news.displayName,
        description: news.description || "",
      });
    }

    const desiredGrants = collectWorkflowGrants(
      news.definition,
      news.autoGrantStepTargets !== false,
      news.grants,
    );
    const managedGrants = await ensureWorkflowGrants(
      client,
      id,
      desiredGrants,
      olds.managedGrants || [],
    );

    let activeRevisionId = olds.activeRevisionId;
    if (stableStringify(olds.definition) !== stableStringify(news.definition)) {
      activeRevisionId = await publishAndActivateWorkflow(client, id, news.definition);
    }

    return {
      outs: {
        ...news,
        description: news.description || "",
        workflowId: id,
        activeRevisionId,
        managedGrants,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.workflow.get", { workflow_id: id });
      await client.call("zo.workflow.delete", {
        workflow_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }

    for (const rec of props.managedGrants || []) {
      try {
        const cur = await client.call("zo.grant.get", { grant_id: rec.grantId });
        if (!cur?.revoked_at) {
          await client.call("zo.grant.revoke", {
            grant_id: rec.grantId,
            scope: { type: rec.scopeType, id: rec.scopeId },
            expected_revision: cur.revision,
          });
        }
      } catch {
        // Ignore if already revoked or scope deleted
      }
    }
  },
};

export class ZoWorkflow extends pulumi.dynamic.Resource {
  declare public readonly workflowId: pulumi.Output<string>;
  declare public readonly activeRevisionId: pulumi.Output<string>;

  constructor(name: string, args: ZoWorkflowArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      workflowProvider,
      name,
      { workflowId: undefined, activeRevisionId: undefined, ...args },
      opts,
      "zo",
      "Workflow",
    );
  }
}
