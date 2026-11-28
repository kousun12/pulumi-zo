/**
 * Core Zo System API client loader and deterministic packaging helpers for `@zo/pulumi`.
 *
 * IMPORTANT: Pulumi dynamic providers serialize method closures into a separate Node
 * worker process. Every helper exported here avoids top-level native/ESM state and
 * loads Node built-ins / `@zocomputer/system-api/node` lazily inside function bodies
 * so closure serialization is 100% self-contained.
 */

import * as pulumi from "@pulumi/pulumi";

export interface ZoAuthConfig {
  /** Saved Zo CLI profile name (from `zo login --profile <name>`). */
  profile?: string;
  /** Target Zo workspace ID (e.g. `wsp_...`). Defaults to ZO_WORKSPACE_ID or profile's selected workspace. */
  workspaceId?: string;
}

export interface ZoCallClient {
  call(
    action: string,
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<any>;
}

/**
 * Resolve default Zo auth configuration from Pulumi stack config (`zo:profile`, `zo:workspaceId`)
 * with environment variable fallback (`ZO_PROFILE`, `ZO_WORKSPACE_ID`).
 */
export function defaultAuth(namespace = "zo"): ZoAuthConfig {
  const cfg = new pulumi.Config(namespace);
  const profile = cfg.get("profile") || process.env.ZO_PROFILE || undefined;
  const workspaceId = cfg.get("workspaceId") || process.env.ZO_WORKSPACE_ID || undefined;
  return {
    ...(profile ? { profile } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

/**
 * Lazily construct an authenticated Zo System API client backed by `@zocomputer/system-api/node`.
 * Uses a runtime dynamic `import()` wrapper so TypeScript CommonJS output never rewrites ESM imports.
 */
export async function getZoClient(
  auth?: ZoAuthConfig,
): Promise<{ client: ZoCallClient; workspaceId: string }> {
  const dynamicImport = new Function("specifier", "return import(specifier)") as (
    specifier: string,
  ) => Promise<any>;
  const sdkNode = await dynamicImport("@zocomputer/system-api/node");

  const opts: Record<string, unknown> = {};
  const profile = auth?.profile || process.env.ZO_PROFILE;
  const requestedWorkspaceId = auth?.workspaceId || process.env.ZO_WORKSPACE_ID;
  if (profile) opts.profile = profile;
  if (requestedWorkspaceId) opts.workspaceId = requestedWorkspaceId;

  const rawClient: ZoCallClient = await sdkNode.createNodeClient(opts);

  // Wrap `.call()` with jittered retry for transient concurrency/throttling errors
  // (e.g. `authorization_changed` when Pulumi creates independent resources in parallel).
  const retryableCodes = new Set([
    "authorization_changed",
    "rate_limited",
    "implementation_unavailable",
    "provider_failure",
    "network",
  ]);
  const client: ZoCallClient = {
    async call(action, input, options) {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          return await rawClient.call(action, input, options);
        } catch (err: any) {
          lastErr = err;
          const code = String(err?.code || "");
          const retryAfter = Number(err?.retryAfterSeconds || 0);
          const isRetryable =
            retryableCodes.has(code) ||
            (code === "conflict" && action.endsWith(".assign")) ||
            Number(err?.httpStatus || 0) >= 500;
          if (!isRetryable || attempt === 5) {
            const detailStr = err?.details ? ` details=${JSON.stringify(err.details)}` : "";
            const wrapped = new Error(`${action} failed [${code || "error"}]: ${err?.message || err}${detailStr}`);
            (wrapped as any).code = code;
            (wrapped as any).httpStatus = err?.httpStatus;
            throw wrapped;
          }
          const baseMs = retryAfter > 0 ? retryAfter * 1000 : 300 * Math.pow(2, attempt);
          const jitterMs = Math.floor(Math.random() * 350);
          await new Promise((r) => setTimeout(r, Math.min(baseMs + jitterMs, 8000)));
        }
      }
      throw lastErr;
    },
  };

  let workspaceId = requestedWorkspaceId || "";
  if (!workspaceId) {
    // Resolve the profile's currently selected workspace via `zo context show --json`
    // (the same mechanism `@zocomputer/system-api/node` uses internally).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const cp = require("node:child_process") as typeof import("node:child_process");
    const ctxArgs = ["context", "show", "--json"];
    if (profile) ctxArgs.push("--profile", profile);
    try {
      const raw = cp.execFileSync("zo", ctxArgs, { encoding: "utf8", timeout: 15_000 }).trim();
      const ctx = JSON.parse(raw);
      workspaceId = String(ctx?.selected_workspace?.workspace_id || "");
    } catch (err: any) {
      throw new Error(
        `Could not resolve Zo workspaceId from \`zo context show\`: ${err?.message || err}. Set \`pulumi config set zo:workspaceId <id>\` or run \`zo login\`.`,
      );
    }
    if (!workspaceId) {
      throw new Error(
        `No selected workspace for Zo profile "${profile || "default"}". Run \`zo context use <workspace-id>\` or set \`pulumi config set zo:workspaceId <id>\`.`,
      );
    }
  }

  return { client, workspaceId };
}

export function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as Record<string, unknown>;
  const code = String(anyErr.code || "");
  const status = Number(anyErr.httpStatus || 0);
  const msg = String(anyErr.message || "");
  return (
    code === "resource_not_found" ||
    code === "not_found" ||
    status === 404 ||
    /not[_ ]found|does not exist|deleted/i.test(msg)
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sha256Hex(data: Buffer | string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require("node:crypto") as typeof import("node:crypto");
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Canonical key-sorted JSON serialization so property ordering differences
 * never cause spurious Pulumi diffs.
 */
export function stableStringify(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (v === null || v === undefined || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(normalize);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(v as Record<string, unknown>).sort()) {
      const val = (v as Record<string, unknown>)[key];
      if (val !== undefined) out[key] = normalize(val);
    }
    return out;
  };
  return JSON.stringify(normalize(value));
}

/**
 * Remove keys with `undefined` values before returning objects to Pulumi's protobuf Struct
 * serializer (which throws "Unexpected struct type." on explicit `undefined` values).
 */
export function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      out[k] = stripUndefined(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Normalize optional tag/tags input into a deduplicated sorted array.
 */
export function normalizeTags(tags?: string[], tag?: string): string[] {
  const set = new Set<string>();
  if (tag && tag.trim()) set.add(tag.trim());
  for (const t of tags || []) {
    if (t && t.trim()) set.add(t.trim());
  }
  return Array.from(set).sort();
}

export async function assignTagsSafe(
  client: ZoCallClient,
  workspaceId: string,
  kind: string,
  id: string,
  tags?: string[],
): Promise<void> {
  if (!tags || tags.length === 0) return;
  try {
    await client.call("zo.tag.assign", {
      workspace_id: workspaceId,
      target: { kind, id },
      tags,
    });
  } catch {
    // Non-fatal if tags were already assigned or resource type doesn't accept tag.assign
  }
}

/**
 * Split a SQL migration script into individual non-empty statements, stripping
 * single-line `--` comments while respecting single-quoted string literals.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let cur = "";
  let inSingleQuote = false;
  let inLineComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        cur += "\n";
      }
      continue;
    }

    if (!inSingleQuote && ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "'") {
      if (inSingleQuote && next === "'") {
        cur += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      cur += ch;
      continue;
    }

    if (!inSingleQuote && ch === ";") {
      const trimmed = cur.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      cur = "";
      continue;
    }

    cur += ch;
  }

  const tail = cur.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

/**
 * Deterministic, dependency-free ZIP archive builder with fixed DOS timestamp
 * (2026-01-01 00:00:00) and sorted entries so identical source + config always
 * produces the exact same SHA-256 digest across machines and runs.
 */
export function buildDeterministicZip(
  entries: Array<{ name: string; content: Buffer }>,
): Buffer {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const zlib = require("node:zlib") as typeof import("node:zlib");

  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = entry.content;
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(comp.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += localHeader.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/** Standard Zo generic JSON object output schema helper for Functions. */
export const GENERIC_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: { "x-zo-json-value": true },
};

/** Standard Zo CloudEvents 1.0 generic_envelope input schema for event-handler Functions. */
export const GENERIC_ENVELOPE_SCHEMA: Record<string, unknown> = {
  additionalProperties: false,
  description: "Zo CloudEvents 1.0 generic event envelope.",
  properties: {
    specversion: { const: "1.0", title: "Specversion", type: "string" },
    id: { maxLength: 200, minLength: 1, title: "Id", type: "string" },
    source: {
      maxLength: 259,
      minLength: 1,
      pattern: "^urn:zo:workspace:[^:/]{1,200}:producer:[a-z][a-z0-9_]{0,31}$",
      title: "Source",
      type: "string",
    },
    type: {
      maxLength: 200,
      minLength: 1,
      pattern:
        "^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\\.events\\.[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)*@v[1-9][0-9]{0,8}$",
      title: "Type",
      type: "string",
    },
    subject: {
      anyOf: [{ maxLength: 200, minLength: 1, type: "string" }, { type: "null" }],
      default: null,
      title: "Subject",
    },
    time: {
      pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,6})?Z$",
      title: "Time",
      type: "string",
    },
    datacontenttype: { const: "application/json", title: "Datacontenttype", type: "string" },
    dataschema: {
      anyOf: [
        { pattern: "^urn:zo:event-contract:sha256:[0-9a-f]{64}$", type: "string" },
        { type: "null" },
      ],
      default: null,
      title: "Dataschema",
    },
    workspaceid: { maxLength: 200, minLength: 1, title: "Workspaceid", type: "string" },
    eventdefinitionid: {
      maxLength: 200,
      minLength: 1,
      title: "Eventdefinitionid",
      type: "string",
    },
    causationid: {
      anyOf: [{ maxLength: 200, minLength: 1, type: "string" }, { type: "null" }],
      default: null,
      title: "Causationid",
    },
    correlationid: {
      anyOf: [{ maxLength: 200, minLength: 1, type: "string" }, { type: "null" }],
      default: null,
      title: "Correlationid",
    },
    causaldepth: { default: 0, maximum: 16, minimum: 0, title: "Causaldepth", type: "integer" },
    data: {
      additionalProperties: { "x-zo-json-value": true },
      title: "Data",
      type: "object",
    },
  },
  required: [
    "specversion",
    "id",
    "source",
    "type",
    "time",
    "datacontenttype",
    "workspaceid",
    "eventdefinitionid",
    "data",
  ],
  title: "EventEnvelope",
  type: "object",
};
