import * as pulumi from "@pulumi/pulumi";
import {
  ZoAuthConfig,
  assignTagsSafe,
  getZoClient,
  isNotFoundError,
  normalizeTags,
  sha256Hex,
  sleep,
  splitSqlStatements,
  stripUndefined,
} from "../client";

export interface ZoDatabaseArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  /** Idempotent SQL DDL statements executed via `zo.database.migrate` on create & schema diff. */
  schemaSql?: pulumi.Input<string>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  /** If true, adopts an existing database with matching displayName instead of creating a new one. */
  adoptExisting?: pulumi.Input<boolean>;
}

const databaseProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const newDigest = sha256Hex(news.schemaSql || "");
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      olds.schemaDigest !== newDigest;
    return { changes, stables: ["databaseId", "workspaceId"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);

    let db: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.database.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      db = (listed?.databases || listed?.items || []).find(
        (d: any) => d.display_name === inputs.displayName,
      );
    }

    if (!db) {
      db = await client.call("zo.database.create", {
        workspace_id: workspaceId,
        display_name: inputs.displayName,
        description: inputs.description || "",
      });
    }

    for (let i = 0; i < 60; i++) {
      const cur = await client.call("zo.database.get", { database_id: db.id });
      if (cur.state === "available") break;
      await sleep(2000);
    }

    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "database", db.id, tags);
    }

    if (inputs.schemaSql) {
      const statements = splitSqlStatements(String(inputs.schemaSql));
      if (statements.length > 0) {
        await client.call("zo.database.migrate", {
          database_id: db.id,
          statements: statements.map((sql) => ({ sql })),
        });
      }
    }

    const schemaDigest = sha256Hex(inputs.schemaSql || "");
    return {
      id: db.id,
      outs: {
        ...inputs,
        description: inputs.description || "",
        databaseId: db.id,
        workspaceId,
        schemaDigest,
      },
    };
  },

  async read(id, props) {
    const { client, workspaceId } = await getZoClient(props?.auth);
    try {
      const cur = await client.call("zo.database.get", { database_id: id });
      const refreshed = stripUndefined({
        ...props,
        displayName: cur.display_name,
        description: cur.description || "",
        databaseId: cur.id,
        workspaceId: cur.workspace_id || workspaceId,
      });
      return { id: cur.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client, workspaceId } = await getZoClient(news.auth);

    if (
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "")
    ) {
      const cur = await client.call("zo.database.get", { database_id: id });
      await client.call("zo.database.update", {
        database_id: id,
        expected_revision: cur.revision,
        display_name: news.displayName,
        description: news.description || "",
      });
    }

    const schemaDigest = sha256Hex(news.schemaSql || "");
    if (news.schemaSql && olds.schemaDigest !== schemaDigest) {
      const statements = splitSqlStatements(String(news.schemaSql));
      if (statements.length > 0) {
        await client.call("zo.database.migrate", {
          database_id: id,
          statements: statements.map((sql) => ({ sql })),
        });
      }
    }

    return {
      outs: {
        ...news,
        description: news.description || "",
        databaseId: id,
        workspaceId: olds.workspaceId || workspaceId,
        schemaDigest,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const cur = await client.call("zo.database.get", { database_id: id });
      await client.call("zo.database.delete", {
        database_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoDatabase extends pulumi.dynamic.Resource {
  declare public readonly databaseId: pulumi.Output<string>;
  declare public readonly workspaceId: pulumi.Output<string>;
  declare public readonly schemaDigest: pulumi.Output<string>;

  constructor(name: string, args: ZoDatabaseArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      databaseProvider,
      name,
      { databaseId: undefined, workspaceId: undefined, schemaDigest: undefined, ...args },
      opts,
      "zo",
      "Database",
    );
  }
}
