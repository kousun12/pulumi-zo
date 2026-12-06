import * as pulumi from "@pulumi/pulumi";
import {
  GENERIC_OUTPUT_SCHEMA,
  ZoAuthConfig,
  assignTagsSafe,
  buildDeterministicZip,
  getZoClient,
  isNotFoundError,
  normalizeTags,
  sha256Hex,
  sleep,
  stableStringify,
  stripUndefined,
} from "../client";

export interface ZoFunctionEntrypoint {
  module: string;
  callable: string;
}

export interface ZoFunctionCredentialSlot {
  name: pulumi.Input<string>;
  definitionId: pulumi.Input<string>;
  definitionSlot?: pulumi.Input<string | null>;
  connectionId?: pulumi.Input<string | null>;
}

export interface ZoFunctionArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Path to a single entrypoint source file (packaged as `main.py` or `main.js`). */
  sourceFilePath?: pulumi.Input<string>;
  /** Path to a directory whose files will be recursively packaged into the function archive. */
  sourceDir?: pulumi.Input<string>;
  /** Inline map of archive relative path -> file text contents (e.g. `{ "main.py": "..." }`). */
  files?: pulumi.Input<Record<string, pulumi.Input<string>>>;
  /** Optional JSON config embedded into the archive as `runtime_config.json`. */
  runtimeConfig?: pulumi.Input<Record<string, unknown>>;
  inputSchema?: pulumi.Input<Record<string, unknown>>;
  outputSchema?: pulumi.Input<Record<string, unknown>>;
  runtime?: pulumi.Input<"python3.12" | "node22" | string>;
  cpu?: pulumi.Input<number>;
  memoryMb?: pulumi.Input<number>;
  timeoutSeconds?: pulumi.Input<number>;
  minInstances?: pulumi.Input<number>;
  maxInstances?: pulumi.Input<number>;
  concurrency?: pulumi.Input<number>;
  invokeEnabled?: pulumi.Input<boolean>;
  httpEnabled?: pulumi.Input<boolean>;
  entrypoints?: pulumi.Input<Record<string, pulumi.Input<ZoFunctionEntrypoint>>>;
  /** Optional Zo Connection credential slots bound at deploy time (zero secrets in code/state). */
  credentialSlots?: pulumi.Input<pulumi.Input<ZoFunctionCredentialSlot>[]>;
  acknowledgeBoundAccounts?: pulumi.Input<pulumi.Input<string>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

function packageFunctionZip(inputs: Record<string, any>): { zipBuf: Buffer; zipSha256: string } {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require("node:path") as typeof import("node:path");

  const entries: Array<{ name: string; content: Buffer }> = [];
  const seen = new Set<string>();

  if (inputs.sourceDir) {
    const rootDir = path.resolve(String(inputs.sourceDir));
    const walk = (dir: string) => {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (
          dirent.name === "__pycache__" ||
          dirent.name === ".DS_Store" ||
          dirent.name === "node_modules" ||
          dirent.name.endsWith(".pyc")
        ) {
          continue;
        }
        const full = path.join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(full);
        } else if (dirent.isFile()) {
          const rel = path.relative(rootDir, full).split(path.sep).join("/");
          entries.push({ name: rel, content: fs.readFileSync(full) });
          seen.add(rel);
        }
      }
    };
    walk(rootDir);
  }

  if (inputs.sourceFilePath) {
    const resolved = path.resolve(String(inputs.sourceFilePath));
    const ext = path.extname(resolved) || ".py";
    const targetName = ext === ".py" ? "main.py" : path.basename(resolved);
    entries.push({ name: targetName, content: fs.readFileSync(resolved) });
    seen.add(targetName);
  }

  if (inputs.files && typeof inputs.files === "object") {
    for (const [name, content] of Object.entries(inputs.files)) {
      if (!seen.has(name)) {
        entries.push({ name, content: Buffer.from(String(content), "utf8") });
        seen.add(name);
      }
    }
  }

  if (inputs.runtimeConfig !== undefined && !seen.has("runtime_config.json")) {
    const cfg = inputs.runtimeConfig || {};
    const cfgJson = JSON.stringify(cfg, Object.keys(cfg).sort(), 2);
    entries.push({ name: "runtime_config.json", content: Buffer.from(cfgJson, "utf8") });
  }

  if (entries.length === 0) {
    throw new Error("ZoFunction requires at least one of sourceFilePath, sourceDir, or files.");
  }

  const zipBuf = buildDeterministicZip(entries);
  return { zipBuf, zipSha256: sha256Hex(zipBuf) };
}

function buildRequirements(inputs: Record<string, any>) {
  return {
    runtime: inputs.runtime || "python3.12",
    cpu: Number(inputs.cpu ?? 1),
    memory_mb: Number(inputs.memoryMb ?? 512),
    timeout_seconds: Number(inputs.timeoutSeconds ?? 60),
    min_instances: Number(inputs.minInstances ?? 0),
    max_instances: Number(inputs.maxInstances ?? 5),
    concurrency: Number(inputs.concurrency ?? 4),
  };
}

function defaultEntrypoints(inputs: Record<string, any>): Record<string, ZoFunctionEntrypoint> {
  if (inputs.entrypoints && Object.keys(inputs.entrypoints).length > 0) {
    return inputs.entrypoints;
  }
  const eps: Record<string, ZoFunctionEntrypoint> = {};
  const invokeEnabled = inputs.invokeEnabled !== undefined ? Boolean(inputs.invokeEnabled) : !inputs.httpEnabled;
  const httpEnabled = Boolean(inputs.httpEnabled);
  if (invokeEnabled) eps.invoke = { module: "main", callable: "handler" };
  if (httpEnabled) eps.http = { module: "main", callable: "app" };
  return eps;
}

async function deployFunctionCode(
  client: any,
  functionId: string,
  inputs: Record<string, any>,
): Promise<{ buildId: string; deploymentId: string; zipSha256: string }> {
  const { zipBuf, zipSha256 } = packageFunctionZip(inputs);
  const requirements = buildRequirements(inputs);
  const entrypoints = defaultEntrypoints(inputs);
  const invokeEnabled =
    inputs.invokeEnabled !== undefined ? Boolean(inputs.invokeEnabled) : !inputs.httpEnabled;
  const httpEnabled = Boolean(inputs.httpEnabled);
  const inputSchema = inputs.inputSchema || {
    type: "object",
    additionalProperties: false,
    properties: {},
  };
  const outputSchema = inputs.outputSchema || {
    type: "object",
    additionalProperties: { "x-zo-json-value": true },
  };

  const up = await client.call("zo.function.upload_source", {
    function_id: functionId,
  });
  const sourceId = up.source_id || up.id;
  const putResp = await fetch(up.upload_url, {
    method: up.upload_method || "PUT",
    headers: up.upload_headers || {},
    body: new Uint8Array(zipBuf),
  });
  if (!putResp.ok) {
    throw new Error(`Function source upload PUT failed: HTTP ${putResp.status}`);
  }

  await client.call("zo.function.complete_source", {
    function_id: functionId,
    source_id: sourceId,
    digest: zipSha256,
    size_bytes: zipBuf.length,
  });

  await client.call("zo.function.publish_contract", {
    function_id: functionId,
    contract_version: 1,
    input_schema: inputSchema,
    output_schema: outputSchema,
  });

  const bld = await client.call("zo.function.build", {
    function_id: functionId,
    source_id: sourceId,
    requirements,
  });
  const buildId: string = bld.build_id || bld.id;

  let buildSucceeded = false;
  for (let i = 0; i < 150; i++) {
    const cur = await client.call("zo.function.get", { function_id: functionId });
    const b = (cur.builds || []).find((x: any) => x.id === buildId);
    if (b?.status === "succeeded") {
      buildSucceeded = true;
      break;
    }
    if (b?.status === "failed" || b?.status === "cancelled") {
      throw new Error(`ZoFunction build ${buildId} ${b.status}: ${JSON.stringify(b.error || b)}`);
    }
    await sleep(2000);
  }
  if (!buildSucceeded) {
    throw new Error(`Timed out waiting for ZoFunction build ${buildId}`);
  }

  const credentialSlots = Array.isArray(inputs.credentialSlots)
    ? inputs.credentialSlots.map((s: any) => ({
        name: s.name,
        definition_id: s.definitionId,
        ...(s.definitionSlot !== undefined ? { definition_slot: s.definitionSlot } : {}),
        ...(s.connectionId !== undefined ? { connection_id: s.connectionId } : {}),
      }))
    : undefined;

  const dep = await client.call("zo.function.deploy", {
    function_id: functionId,
    build_id: buildId,
    contract_version: 1,
    requirements,
    entrypoints,
    invoke_enabled: invokeEnabled,
    http_enabled: httpEnabled,
    ...(credentialSlots && credentialSlots.length > 0 ? { credential_slots: credentialSlots } : {}),
    ...(inputs.acknowledgeBoundAccounts && inputs.acknowledgeBoundAccounts.length > 0
      ? { acknowledge_bound_accounts: inputs.acknowledgeBoundAccounts }
      : {}),
  });
  const deploymentId: string = dep.deployment_id || dep.id;

  let deployReady = false;
  for (let i = 0; i < 150; i++) {
    const cur = await client.call("zo.function.get", { function_id: functionId });
    const d = (cur.deployments || []).find((x: any) => x.id === deploymentId);
    if (d?.status === "ready") {
      deployReady = true;
      break;
    }
    if (d?.status === "failed" || d?.status === "cancelled") {
      throw new Error(`ZoFunction deploy ${deploymentId} ${d.status}: ${JSON.stringify(d.error || d)}`);
    }
    await sleep(2000);
  }
  if (!deployReady) {
    throw new Error(`Timed out waiting for ZoFunction deployment ${deploymentId}`);
  }

  if (invokeEnabled) {
    const cur = await client.call("zo.function.get", { function_id: functionId });
    await client.call("zo.function.activate", {
      function_id: functionId,
      deployment_id: deploymentId,
      expected_revision: cur.revision,
      ...(inputs.acknowledgeBoundAccounts && inputs.acknowledgeBoundAccounts.length > 0
        ? { acknowledge_bound_accounts: inputs.acknowledgeBoundAccounts }
        : {}),
    });
  }

  return { buildId, deploymentId, zipSha256 };
}

const functionProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const { zipSha256: wantSha } = packageFunctionZip(news);
    const metaChanged =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "");
    const codeOrSpecChanged =
      olds.zipSha256 !== wantSha ||
      stableStringify(buildRequirements(olds)) !== stableStringify(buildRequirements(news)) ||
      stableStringify(defaultEntrypoints(olds)) !== stableStringify(defaultEntrypoints(news)) ||
      Boolean(olds.invokeEnabled ?? !olds.httpEnabled) !==
        Boolean(news.invokeEnabled ?? !news.httpEnabled) ||
      Boolean(olds.httpEnabled) !== Boolean(news.httpEnabled) ||
      stableStringify(olds.inputSchema || null) !== stableStringify(news.inputSchema || null) ||
      stableStringify(olds.outputSchema || null) !== stableStringify(news.outputSchema || null) ||
      stableStringify(olds.credentialSlots || []) !== stableStringify(news.credentialSlots || []);
    return {
      changes: metaChanged || codeOrSpecChanged,
      stables: codeOrSpecChanged ? ["functionId"] : ["functionId", "buildId", "deploymentId", "zipSha256"],
    };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);

    let fn: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.function.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      fn = (listed?.functions || listed?.items || []).find(
        (f: any) => f.display_name === inputs.displayName,
      );
    }

    let createdNew = false;
    if (!fn) {
      fn = await client.call("zo.function.create", {
        workspace_id: workspaceId,
        display_name: inputs.displayName,
        description: inputs.description || "",
      });
      createdNew = true;
    }

    await assignTagsSafe(client, workspaceId, "function", fn.id, tags);
    try {
      const { buildId, deploymentId, zipSha256 } = await deployFunctionCode(client, fn.id, inputs);
      return {
        id: fn.id,
        outs: {
          ...inputs,
          description: inputs.description || "",
          functionId: fn.id,
          buildId,
          deploymentId,
          zipSha256,
        },
      };
    } catch (err) {
      if (createdNew) {
        try {
          const cur = await client.call("zo.function.get", { function_id: fn.id });
          await client.call("zo.function.delete", {
            function_id: fn.id,
            expected_revision: cur.revision,
          });
        } catch {
          // Best-effort cleanup of transactional create
        }
      }
      throw err;
    }
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.function.get", { function_id: id });
      const activeDeploymentId =
        cur.active_deployment_id ||
        (cur.deployments || []).find((d: any) => d.status === "ready")?.id ||
        props?.deploymentId;
      const refreshed = stripUndefined({
        ...props,
        functionId: cur.id,
        displayName: cur.display_name,
        description: cur.description || "",
        deploymentId: activeDeploymentId,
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
      const cur = await client.call("zo.function.get", { function_id: id });
      await client.call("zo.function.update", {
        function_id: id,
        expected_revision: cur.revision,
        display_name: news.displayName,
        description: news.description || "",
      });
    }

    const { zipSha256: wantSha } = packageFunctionZip(news);
    const needsRedeploy =
      olds.zipSha256 !== wantSha ||
      stableStringify(buildRequirements(olds)) !== stableStringify(buildRequirements(news)) ||
      stableStringify(defaultEntrypoints(olds)) !== stableStringify(defaultEntrypoints(news)) ||
      Boolean(olds.invokeEnabled ?? !olds.httpEnabled) !==
        Boolean(news.invokeEnabled ?? !news.httpEnabled) ||
      Boolean(olds.httpEnabled) !== Boolean(news.httpEnabled) ||
      stableStringify(olds.inputSchema || null) !== stableStringify(news.inputSchema || null) ||
      stableStringify(olds.outputSchema || null) !== stableStringify(news.outputSchema || null) ||
      stableStringify(olds.credentialSlots || []) !== stableStringify(news.credentialSlots || []);

    let buildId = olds.buildId;
    let deploymentId = olds.deploymentId;
    let zipSha256 = olds.zipSha256;

    if (needsRedeploy) {
      const res = await deployFunctionCode(client, id, news);
      buildId = res.buildId;
      deploymentId = res.deploymentId;
      zipSha256 = res.zipSha256;
    }

    return {
      outs: {
        ...news,
        description: news.description || "",
        functionId: id,
        buildId,
        deploymentId,
        zipSha256,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.function.get", { function_id: id });
      await client.call("zo.function.delete", {
        function_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoFunction extends pulumi.dynamic.Resource {
  declare public readonly functionId: pulumi.Output<string>;
  declare public readonly buildId: pulumi.Output<string>;
  declare public readonly deploymentId: pulumi.Output<string>;
  declare public readonly zipSha256: pulumi.Output<string>;

  constructor(name: string, args: ZoFunctionArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      functionProvider,
      name,
      {
        functionId: undefined,
        buildId: undefined,
        deploymentId: undefined,
        zipSha256: undefined,
        ...args,
      },
      opts,
      "zo",
      "Function",
    );
  }
}

export { GENERIC_OUTPUT_SCHEMA };
