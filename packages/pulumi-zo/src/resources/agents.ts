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

export interface ZoAgentArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Model identifier (e.g. `zo:openai/gpt-6-luna`, `zo:google/gemini-4-neon`). */
  model: pulumi.Input<string>;
  /** Optional reasoning effort level (e.g. `low`, `medium`, `high`, `xhigh`). */
  reasoning?: pulumi.Input<string>;
  /** Inline system prompt instructions. */
  systemPrompt?: pulumi.Input<string>;
  /** Optional Knowledge file ID used as instructions_file. */
  instructionsFile?: pulumi.Input<string>;
  /** Optional Knowledge file IDs attached to the agent's context (0..8). */
  contextFiles?: pulumi.Input<pulumi.Input<string>[]>;
  /** Optional Knowledge skill file IDs. */
  skillFiles?: pulumi.Input<pulumi.Input<string>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

function buildNativeConfig(inputs: Record<string, any>): Record<string, unknown> {
  const cfg: Record<string, unknown> = {
    model: inputs.model,
  };
  if (inputs.reasoning) cfg.reasoning = inputs.reasoning;
  if (inputs.systemPrompt !== undefined && inputs.systemPrompt !== null) {
    cfg.system_prompt = inputs.systemPrompt;
  }
  if (inputs.instructionsFile) cfg.instructions_file = inputs.instructionsFile;
  if (inputs.contextFiles && inputs.contextFiles.length > 0) {
    cfg.context_files = inputs.contextFiles;
  }
  if (inputs.skillFiles && inputs.skillFiles.length > 0) {
    cfg.skill_files = inputs.skillFiles;
  }
  return cfg;
}

const agentProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const oldCfg = buildNativeConfig(olds);
    const newCfg = buildNativeConfig(news);
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      stableStringify(oldCfg) !== stableStringify(newCfg);
    return { changes, stables: ["agentId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const configuration = buildNativeConfig(inputs);

    let agentId = "";
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.agent.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      const existing = (listed?.agents || listed?.items || []).find(
        (a: any) => a.display_name === inputs.displayName,
      );
      if (existing) {
        agentId = existing.id;
        const cur = await client.call("zo.agent.get", { agent_id: agentId });
        await client.call("zo.agent.update", {
          agent_id: agentId,
          expected_revision: cur.revision,
          display_name: inputs.displayName,
          description: inputs.description || "",
          configuration,
        });
        await assignTagsSafe(client, workspaceId, "agent", agentId, tags);
      }
    }

    if (!agentId) {
      const created = await client.call("zo.agent.create", {
        workspace_id: workspaceId,
        display_name: inputs.displayName,
        description: inputs.description || "",
        implementation: "zo.native",
        configuration,
      });
      agentId = created.id;
      await assignTagsSafe(client, workspaceId, "agent", agentId, tags);
    }

    return {
      id: agentId,
      outs: {
        ...inputs,
        description: inputs.description || "",
        agentId,
      },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.agent.get", { agent_id: id });
      const cfg = cur.configuration || {};
      const refreshed = stripUndefined({
        ...props,
        agentId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        model: cfg.model || props?.model,
        reasoning: cfg.reasoning || undefined,
        systemPrompt:
          cfg.system_prompt !== undefined && cfg.system_prompt !== null
            ? cfg.system_prompt
            : undefined,
        instructionsFile: cfg.instructions_file || undefined,
        contextFiles:
          Array.isArray(cfg.context_files) && cfg.context_files.length > 0
            ? cfg.context_files
            : undefined,
        skillFiles:
          Array.isArray(cfg.skill_files) && cfg.skill_files.length > 0
            ? cfg.skill_files
            : undefined,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const cur = await client.call("zo.agent.get", { agent_id: id });
    await client.call("zo.agent.update", {
      agent_id: id,
      expected_revision: cur.revision,
      display_name: news.displayName,
      description: news.description || "",
      configuration: buildNativeConfig(news),
    });
    return {
      outs: {
        ...news,
        description: news.description || "",
        agentId: id,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.agent.get", { agent_id: id });
      await client.call("zo.agent.delete", {
        agent_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoAgent extends pulumi.dynamic.Resource {
  declare public readonly agentId: pulumi.Output<string>;

  constructor(name: string, args: ZoAgentArgs, opts?: pulumi.CustomResourceOptions) {
    super(agentProvider, name, { agentId: undefined, ...args }, opts, "zo", "Agent");
  }
}
