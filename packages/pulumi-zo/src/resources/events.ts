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

/* ============================================================================
 * ZoEvent
 * ========================================================================== */

export interface ZoEventArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  /** Event short name, e.g. `incident.reported` (becomes `<publisher>.events.<name>@v<version>`). */
  name: pulumi.Input<string>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Optional publisher namespace override (defaults to sanitized workspace slug/display name). */
  publisher?: pulumi.Input<string>;
  version?: pulumi.Input<number>;
  /**
   * Zo permanently retires deleted `(publisher, name, version)` event types.
   * When true (default), automatically bumps `version` on 409 conflict so repeated
   * `pulumi destroy` -> `pulumi up` cycles succeed seamlessly.
   */
  autoBumpVersion?: pulumi.Input<boolean>;
  payloadSchema: pulumi.Input<Record<string, unknown>>;
  filterPaths?: pulumi.Input<pulumi.Input<string>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

const eventProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const replaces: string[] = [];
    if (olds.name !== news.name) replaces.push("name");
    if ((olds.version || 1) !== (news.version || 1)) replaces.push("version");
    if (news.publisher && olds.publisher && olds.publisher !== news.publisher) {
      replaces.push("publisher");
    }
    if (stableStringify(olds.payloadSchema) !== stableStringify(news.payloadSchema)) {
      replaces.push("payloadSchema");
    }
    if (stableStringify(olds.filterPaths || []) !== stableStringify(news.filterPaths || [])) {
      replaces.push("filterPaths");
    }
    if (replaces.length > 0) {
      return { changes: true, replaces, deleteBeforeReplace: true };
    }
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "");
    return { changes, stables: ["eventId", "eventType", "handlerInputSchema"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const version = Number(inputs.version || 1);

    let publisher = inputs.publisher ? String(inputs.publisher) : "";
    if (!publisher) {
      const ws = await client.call("zo.workspace.get", { workspace_id: workspaceId });
      const raw = String(ws.handle || ws.slug || ws.publisher || ws.display_name || "workspace");
      publisher = raw
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "");
    }
    const fullType = `${publisher}.events.${inputs.name}@v${version}`;

    let ev: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.event.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      ev = (listed?.events || listed?.items || []).find(
        (e: any) => e.event_type === fullType || e.type === fullType,
      );
    }

    let resolvedVersion = version;
    if (!ev) {
      const maxAttempts = inputs.autoBumpVersion === false ? 1 : 20;
      for (let bump = 0; bump < maxAttempts; bump++) {
        resolvedVersion = version + bump;
        try {
          ev = await client.call("zo.event.create", {
            workspace_id: workspaceId,
            publisher,
            name: inputs.name,
            version: resolvedVersion,
            display_name: inputs.displayName,
            description: inputs.description || "",
            payload_schema: inputs.payloadSchema,
            filter_paths: inputs.filterPaths || [],
          });
          break;
        } catch (err: any) {
          const isConflict =
            String(err?.code || "") === "conflict" || Number(err?.httpStatus || 0) === 409;
          if (!isConflict || bump === maxAttempts - 1) throw err;
        }
      }
    }
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "event", ev.id, tags);
    }

    const detail = await client.call("zo.event.get", { event_id: ev.id });
    return {
      id: ev.id,
      outs: stripUndefined({
        ...inputs,
        publisher,
        version,
        resolvedVersion,
        description: inputs.description || "",
        eventId: ev.id,
        eventType: detail.event_type || `${publisher}.events.${inputs.name}@v${resolvedVersion}`,
        handlerInputSchema: detail.handler_input_schema,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const detail = await client.call("zo.event.get", { event_id: id });
      const refreshed = stripUndefined({
        ...props,
        displayName: detail.display_name,
        description: detail.description || "",
        eventId: detail.id,
        eventType: detail.event_type,
        handlerInputSchema: detail.handler_input_schema,
      });
      return { id: detail.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.event.get", { event_id: id });
    await client.call("zo.event.update", {
      event_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
    });
    return {
      outs: {
        ...olds,
        ...news,
        description: news.description || "",
        eventId: id,
        eventType: cur.event_type,
        handlerInputSchema: cur.handler_input_schema,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.event.get", { event_id: id });
      await client.call("zo.event.delete", {
        event_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoEvent extends pulumi.dynamic.Resource {
  declare public readonly eventId: pulumi.Output<string>;
  declare public readonly eventType: pulumi.Output<string>;
  declare public readonly handlerInputSchema: pulumi.Output<Record<string, unknown>>;

  constructor(name: string, args: ZoEventArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      eventProvider,
      name,
      { eventId: undefined, eventType: undefined, handlerInputSchema: undefined, ...args },
      opts,
      "zo",
      "Event",
    );
  }
}

/* ============================================================================
 * ZoSubscription
 * ========================================================================== */

/** Built-in Zo event ID emitted whenever a `ZoSchedule` fires (`zo.events.schedule.due@v1`). */
export const SCHEDULE_DUE_EVENT_ID = "event_zo_schedule_due_v1";

export interface ZoSubscriptionArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  eventId: pulumi.Input<string>;
  handlerResourceType: pulumi.Input<"function" | "workflow" | "agent">;
  handlerResourceId?: pulumi.Input<string>;
  workflowId?: pulumi.Input<string>;
  agentId?: pulumi.Input<string>;
  handlerEntrypoint?: pulumi.Input<string>;
  inputContractVersion?: pulumi.Input<number>;
  inputContractKind?: pulumi.Input<"exact_event" | "generic_envelope">;
  executionPrincipalId?: pulumi.Input<string>;
  filter?: pulumi.Input<Record<string, unknown>>;
  agentPriority?: pulumi.Input<"queue" | "steer" | "interrupt">;
  agentSessionPolicy?: pulumi.Input<"new" | "fixed" | "per_conversation">;
  /** Up to 4,096 characters of trigger-specific instructions delivered alongside each event to an Agent handler. */
  agentInstructions?: pulumi.Input<string>;
  lifecycle?: pulumi.Input<"active" | "paused">;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

const subscriptionProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    if (olds.eventId !== news.eventId) {
      return { changes: true, replaces: ["eventId"], deleteBeforeReplace: true };
    }
    const pick = (o: Record<string, any>) => ({
      displayName: o.displayName,
      description: o.description || "",
      handlerResourceType: o.handlerResourceType,
      handlerResourceId: o.handlerResourceId || null,
      workflowId: o.workflowId || null,
      agentId: o.agentId || null,
      handlerEntrypoint: o.handlerEntrypoint || null,
      inputContractVersion: o.inputContractVersion ?? null,
      inputContractKind: o.inputContractKind || null,
      executionPrincipalId: o.executionPrincipalId || null,
      filter: o.filter || null,
      agentPriority: o.agentPriority || null,
      agentSessionPolicy: o.agentSessionPolicy || null,
      agentInstructions: o.agentInstructions || null,
      lifecycle: o.lifecycle || "active",
    });
    return {
      changes: stableStringify(pick(olds)) !== stableStringify(pick(news)),
      stables: ["subscriptionId"],
    };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const desiredLifecycle = inputs.lifecycle || "active";

    let sub: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.subscription.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      sub = (listed?.subscriptions || listed?.items || []).find(
        (s: any) => s.display_name === inputs.displayName,
      );
    }

    if (!sub) {
      sub = await client.call("zo.subscription.create", {
        workspace_id: workspaceId,
        event_id: inputs.eventId,
        display_name: inputs.displayName,
        description: inputs.description || "",
        handler_resource_type: inputs.handlerResourceType,
        ...(inputs.handlerResourceId ? { handler_resource_id: inputs.handlerResourceId } : {}),
        ...(inputs.workflowId ? { workflow_id: inputs.workflowId } : {}),
        ...(inputs.agentId ? { agent_id: inputs.agentId } : {}),
        ...(inputs.handlerEntrypoint ? { handler_entrypoint: inputs.handlerEntrypoint } : {}),
        ...(inputs.inputContractVersion !== undefined
          ? { input_contract_version: inputs.inputContractVersion }
          : {}),
        ...(inputs.inputContractKind ? { input_contract_kind: inputs.inputContractKind } : {}),
        ...(inputs.executionPrincipalId
          ? { execution_principal_id: inputs.executionPrincipalId }
          : {}),
        ...(inputs.filter ? { filter: inputs.filter } : {}),
        ...(inputs.agentPriority ? { agent_priority: inputs.agentPriority } : {}),
        ...(inputs.agentSessionPolicy ? { agent_session_policy: inputs.agentSessionPolicy } : {}),
        ...(inputs.agentInstructions ? { agent_instructions: inputs.agentInstructions } : {}),
      });
    }
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "subscription", sub.id, tags);
    }
    if (desiredLifecycle === "paused") {
      const cur = await client.call("zo.subscription.get", { subscription_id: sub.id });
      if (cur.lifecycle !== "paused") {
        await client.call("zo.subscription.update", {
          subscription_id: sub.id,
          expected_revision: cur.revision,
          display_name: inputs.displayName,
          description: inputs.description || "",
          handler_resource_type: inputs.handlerResourceType,
          ...(inputs.handlerResourceId ? { handler_resource_id: inputs.handlerResourceId } : {}),
          ...(inputs.workflowId ? { workflow_id: inputs.workflowId } : {}),
          ...(inputs.agentId ? { agent_id: inputs.agentId } : {}),
          ...(inputs.handlerEntrypoint ? { handler_entrypoint: inputs.handlerEntrypoint } : {}),
          ...(inputs.inputContractVersion !== undefined
            ? { input_contract_version: inputs.inputContractVersion }
            : {}),
          ...(inputs.inputContractKind ? { input_contract_kind: inputs.inputContractKind } : {}),
          ...(inputs.executionPrincipalId
            ? { execution_principal_id: inputs.executionPrincipalId }
            : {}),
          ...(inputs.filter ? { filter: inputs.filter } : {}),
          ...(inputs.agentPriority ? { agent_priority: inputs.agentPriority } : {}),
          ...(inputs.agentSessionPolicy ? { agent_session_policy: inputs.agentSessionPolicy } : {}),
          ...(inputs.agentInstructions ? { agent_instructions: inputs.agentInstructions } : {}),
          lifecycle: "paused",
        });
      }
    }

    return {
      id: sub.id,
      outs: stripUndefined({
        ...inputs,
        description: inputs.description || "",
        lifecycle: desiredLifecycle,
        subscriptionId: sub.id,
      }),
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.subscription.get", { subscription_id: id });
      const hType = cur.handler_resource_type || props?.handlerResourceType;
      const refreshed = stripUndefined({
        ...props,
        subscriptionId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        eventId: cur.event_id || cur.properties?.event_id || props?.eventId,
        handlerResourceType: hType,
        handlerResourceId:
          hType === "function" ? (cur.handler_resource_id ?? props?.handlerResourceId) : undefined,
        workflowId:
          hType === "workflow"
            ? (cur.workflow_id ?? cur.handler_resource_id ?? props?.workflowId)
            : undefined,
        agentId:
          hType === "agent"
            ? (cur.agent_id ?? cur.handler_resource_id ?? props?.agentId)
            : undefined,
        handlerEntrypoint: cur.handler_entrypoint ?? props?.handlerEntrypoint,
        inputContractVersion: cur.input_contract_version ?? props?.inputContractVersion,
        inputContractKind: cur.input_contract_kind ?? props?.inputContractKind,
        executionPrincipalId:
          hType === "agent"
            ? undefined
            : (cur.execution_principal_id ?? cur.execution_principal?.id ?? props?.executionPrincipalId),
        filter: cur.filter ?? props?.filter,
        agentPriority: hType === "agent" ? (cur.agent_priority ?? props?.agentPriority) : undefined,
        agentSessionPolicy:
          hType === "agent" ? (cur.agent_session_policy ?? props?.agentSessionPolicy) : undefined,
        agentInstructions:
          hType === "agent" ? (cur.agent_instructions ?? props?.agentInstructions) : undefined,
        lifecycle: cur.lifecycle || props?.lifecycle || "active",
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.subscription.get", { subscription_id: id });
    const lifecycle = news.lifecycle || cur.lifecycle || "active";
    await client.call("zo.subscription.update", {
      subscription_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
      handler_resource_type: news.handlerResourceType,
      ...(news.handlerResourceId ? { handler_resource_id: news.handlerResourceId } : {}),
      ...(news.workflowId ? { workflow_id: news.workflowId } : {}),
      ...(news.agentId ? { agent_id: news.agentId } : {}),
      ...(news.handlerEntrypoint ? { handler_entrypoint: news.handlerEntrypoint } : {}),
      ...(news.inputContractVersion !== undefined
        ? { input_contract_version: news.inputContractVersion }
        : {}),
      ...(news.inputContractKind ? { input_contract_kind: news.inputContractKind } : {}),
      ...(news.executionPrincipalId ? { execution_principal_id: news.executionPrincipalId } : {}),
      ...(news.filter !== undefined ? { filter: news.filter } : {}),
      ...(news.agentPriority ? { agent_priority: news.agentPriority } : {}),
      ...(news.agentSessionPolicy ? { agent_session_policy: news.agentSessionPolicy } : {}),
      ...(news.agentInstructions !== undefined ? { agent_instructions: news.agentInstructions } : {}),
      lifecycle,
    });
    return {
      outs: stripUndefined({
        ...news,
        description: news.description || "",
        lifecycle,
        subscriptionId: id,
      }),
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.subscription.get", { subscription_id: id });
      await client.call("zo.subscription.delete", {
        subscription_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoSubscription extends pulumi.dynamic.Resource {
  declare public readonly subscriptionId: pulumi.Output<string>;

  constructor(name: string, args: ZoSubscriptionArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      subscriptionProvider,
      name,
      { subscriptionId: undefined, ...args },
      opts,
      "zo",
      "Subscription",
    );
  }
}

/* ============================================================================
 * ZoSchedule
 * ========================================================================== */

export interface ZoScheduleArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  rrule: pulumi.Input<string>;
  timezone?: pulumi.Input<string>;
  lifecycle?: pulumi.Input<"paused" | "active">;
  data?: pulumi.Input<Record<string, unknown>>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

const scheduleProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      olds.rrule !== news.rrule ||
      (olds.timezone || "UTC") !== (news.timezone || "UTC") ||
      (olds.lifecycle || "paused") !== (news.lifecycle || "paused") ||
      stableStringify(olds.data || {}) !== stableStringify(news.data || {});
    return { changes, stables: ["scheduleId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const timezone = inputs.timezone || "UTC";
    const desiredLifecycle = inputs.lifecycle || "paused";

    let sched: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.schedule.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      sched = (listed?.schedules || listed?.items || []).find(
        (s: any) => s.display_name === inputs.displayName,
      );
    }

    if (!sched) {
      const startAt = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
      sched = await client.call("zo.schedule.create", {
        workspace_id: workspaceId,
        display_name: inputs.displayName,
        description: inputs.description || "",
        rrule: inputs.rrule,
        start_at: startAt,
        timezone,
        data: inputs.data || {},
      });
    }
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "schedule", sched.id, tags);
    }

    const cur = await client.call("zo.schedule.get", { schedule_id: sched.id });
    if (cur.lifecycle !== desiredLifecycle) {
      await client.call("zo.schedule.update", {
        schedule_id: sched.id,
        expected_revision: cur.revision,
        display_name: inputs.displayName,
        description: inputs.description || "",
        rrule: inputs.rrule,
        start_at: cur.start_at,
        timezone,
        data: inputs.data || {},
        lifecycle: desiredLifecycle,
      });
    }

    return {
      id: sched.id,
      outs: {
        ...inputs,
        description: inputs.description || "",
        timezone,
        lifecycle: desiredLifecycle,
        data: inputs.data || {},
        scheduleId: sched.id,
      },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.schedule.get", { schedule_id: id });
      const refreshed = {
        ...props,
        scheduleId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        rrule: cur.rrule,
        timezone: cur.timezone || "UTC",
        lifecycle: cur.lifecycle,
        data: cur.data || {},
      };
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.schedule.get", { schedule_id: id });
    const timezone = news.timezone || "UTC";
    const lifecycle = news.lifecycle || "paused";
    await client.call("zo.schedule.update", {
      schedule_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
      rrule: news.rrule,
      start_at: cur.start_at,
      timezone,
      data: news.data || {},
      lifecycle,
    });
    return {
      outs: {
        ...news,
        description: news.description || "",
        timezone,
        lifecycle,
        data: news.data || {},
        scheduleId: id,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.schedule.get", { schedule_id: id });
      await client.call("zo.schedule.delete", {
        schedule_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoSchedule extends pulumi.dynamic.Resource {
  declare public readonly scheduleId: pulumi.Output<string>;

  constructor(name: string, args: ZoScheduleArgs, opts?: pulumi.CustomResourceOptions) {
    super(scheduleProvider, name, { scheduleId: undefined, ...args }, opts, "zo", "Schedule");
  }
}
