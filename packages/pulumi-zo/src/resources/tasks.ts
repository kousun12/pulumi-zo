import * as pulumi from "@pulumi/pulumi";
import { ZoAuthConfig, assignTagsSafe, getZoClient, isNotFoundError, normalizeTags, stripUndefined } from "../client";

export type ZoTaskStatus = "backlog" | "ready" | "in_progress" | "failed" | "done" | "cancelled";

export interface ZoTaskArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  title: pulumi.Input<string>;
  body?: pulumi.Input<string>;
  status?: pulumi.Input<ZoTaskStatus>;
  parent?: pulumi.Input<string>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
}

const taskProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const changes =
      olds.title !== news.title ||
      (olds.body || "") !== (news.body || "") ||
      (olds.status || "ready") !== (news.status || "ready") ||
      (olds.parent || null) !== (news.parent || null);
    return { changes, stables: ["taskId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const status = inputs.status || "ready";
    const created = await client.call("zo.task.create", {
      workspace_id: workspaceId,
      title: inputs.title,
      body: inputs.body || "",
      status,
      ...(inputs.parent ? { parent: inputs.parent } : {}),
    });
    const taskId: string = created.id || created.task?.id;
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "task", taskId, tags);
    }
    return {
      id: taskId,
      outs: {
        ...inputs,
        body: inputs.body || "",
        status,
        taskId,
        workspaceId,
      },
    };
  },

  async read(id, props) {
    const { client, workspaceId } = await getZoClient(props?.auth);
    try {
      const res = await client.call("zo.task.get", {
        workspace_id: props?.workspaceId || workspaceId,
        task: id,
      });
      const t = res.task || res;
      const refreshed = stripUndefined({
        ...props,
        taskId: t.id || id,
        workspaceId: props?.workspaceId || workspaceId,
        title: t.title,
        body: t.body || "",
        status: t.status || props?.status || "ready",
        ...(t.parent ? { parent: t.parent } : {}),
      });
      return { id: t.id || id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client, workspaceId } = await getZoClient(news.auth);
    const wsId = olds.workspaceId || workspaceId;
    const status = news.status || "ready";
    await client.call("zo.task.update", {
      workspace_id: wsId,
      task: id,
      title: news.title,
      body: news.body || "",
      status,
      ...(news.parent !== undefined ? { parent: news.parent } : {}),
    });
    return {
      outs: {
        ...news,
        body: news.body || "",
        status,
        taskId: id,
        workspaceId: wsId,
      },
    };
  },

  async delete(id, props) {
    const { client, workspaceId } = await getZoClient(props.auth);
    try {
      await client.call("zo.task.delete", {
        workspace_id: props.workspaceId || workspaceId,
        task: id,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoTask extends pulumi.dynamic.Resource {
  declare public readonly taskId: pulumi.Output<string>;

  constructor(name: string, args: ZoTaskArgs, opts?: pulumi.CustomResourceOptions) {
    super(taskProvider, name, { taskId: undefined, ...args }, opts, "zo", "Task");
  }
}
