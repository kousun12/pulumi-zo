import * as pulumi from "@pulumi/pulumi";
import { ZoAuthConfig, getZoClient, isNotFoundError, sha256Hex, stripUndefined } from "../client";

export interface ZoFolderArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  /** Full Knowledge path, e.g. `/workspace/PulumiDemo`. */
  folderPath: pulumi.Input<string>;
}

const folderProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const oldPath = String(olds.folderPath || "").replace(/\/+$/, "");
    const newPath = String(news.folderPath || "").replace(/\/+$/, "");
    return {
      changes: oldPath !== newPath,
      replaces: oldPath !== newPath ? ["folderPath"] : [],
    };
  },

  async create(inputs) {
    const { client } = await getZoClient(inputs.auth);
    const full = String(inputs.folderPath).replace(/\/+$/, "");
    const segments = full.split("/").filter(Boolean);
    if (segments.length < 2) {
      throw new Error(`ZoFolder folderPath must include a child under a home root (e.g. /workspace/MyFolder), got: ${full}`);
    }
    const name = segments[segments.length - 1];
    const parentPath = "/" + segments.slice(0, -1).join("/");

    try {
      const existing = await client.call("zo.kb.list", { path: full });
      if (existing?.folder?.id) {
        return {
          id: existing.folder.id,
          outs: { ...inputs, folderPath: full, folderId: existing.folder.id },
        };
      }
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }

    const created = await client.call("zo.folder.create", {
      parent_path: parentPath,
      name,
      create_parent_folders: true,
    });
    const folderId = created.id || created.folder?.id;
    return {
      id: folderId,
      outs: { ...inputs, folderPath: full, folderId },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const listed = await client.call("zo.kb.list", { path: props?.folderPath });
      const folder = listed?.folder;
      if (!folder?.id) return {};
      const refreshed = stripUndefined({
        ...props,
        folderPath: folder.path || props?.folderPath,
        folderId: folder.id,
      });
      return { id: folder.id || id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      // Purge any soft-deleted (trashed) child files still referencing this folder
      try {
        const trashed = await client.call("zo.trash.list", {}, { query: { limit: 100 } });
        for (const f of trashed?.files || trashed?.items || []) {
          if (f.parent_folder_id === id) {
            try {
              await client.call("zo.file.purge", {
                file_id: f.id,
                expected_revision: f.revision,
              });
            } catch {
              // Ignore if already purged
            }
          }
        }
      } catch {
        // Non-fatal if trash.list unavailable
      }
      const listed = await client.call("zo.kb.list", { path: props.folderPath });
      const rev = listed?.folder?.revision;
      try {
        await client.call("zo.folder.delete", {
          folder_id: id,
          ...(rev !== undefined ? { expected_revision: rev } : {}),
        });
      } catch (delErr: any) {
        // Zo may return 409 conflict when deleting an empty folder (or a parent of empty
        // folders) that previously held purged files or revoked grants. If no active files
        // remain in this folder, allow Pulumi destroy to finish cleanly.
        const isConflict =
          String(delErr?.code || "") === "conflict" || Number(delErr?.httpStatus || 0) === 409;
        const hasActiveFiles =
          Array.isArray(listed?.entries) &&
          listed.entries.some((e: any) => e?.kind === "file");
        if (isConflict && !hasActiveFiles) {
          return;
        }
        throw delErr;
      }
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoFolder extends pulumi.dynamic.Resource {
  declare public readonly folderId: pulumi.Output<string>;

  constructor(name: string, args: ZoFolderArgs, opts?: pulumi.CustomResourceOptions) {
    super(folderProvider, name, { folderId: undefined, ...args }, opts, "zo", "Folder");
  }
}

export interface ZoKnowledgeFileArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  parentPath: pulumi.Input<string>;
  fileName: pulumi.Input<string>;
  content: pulumi.Input<string>;
  /** When true, skips overwriting live content on subsequent updates (useful for agent-curated files). */
  preserveIfModified?: pulumi.Input<boolean>;
  /** Permanently purge from trash on `pulumi destroy` (default: true). */
  purgeOnDelete?: pulumi.Input<boolean>;
}

const knowledgeFileProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    const oldParent = String(olds.parentPath || "").replace(/\/+$/, "");
    const newParent = String(news.parentPath || "").replace(/\/+$/, "");
    const replaces: string[] = [];
    if (oldParent !== newParent) replaces.push("parentPath");
    if (olds.fileName !== news.fileName) replaces.push("fileName");
    if (replaces.length > 0) return { changes: true, replaces, deleteBeforeReplace: true };

    if (news.preserveIfModified) return { changes: false, stables: ["fileId", "filePath"] };
    const newDigest = sha256Hex(news.content || "");
    return {
      changes: olds.contentDigest !== newDigest,
      stables: ["fileId", "filePath"],
    };
  },

  async create(inputs) {
    const { client } = await getZoClient(inputs.auth);
    const parent = String(inputs.parentPath).replace(/\/+$/, "");
    const fullPath = `${parent}/${inputs.fileName}`;
    const content = String(inputs.content ?? "");
    const contentDigest = sha256Hex(content);

    try {
      const existing = await client.call("zo.file.get_metadata", { path: fullPath });
      if (!inputs.preserveIfModified) {
        await client.call("zo.file.update", {
          file_id: existing.id,
          content,
          expected_revision: existing.revision,
        });
      }
      return {
        id: existing.id,
        outs: {
          ...inputs,
          parentPath: parent,
          fileId: existing.id,
          filePath: fullPath,
          contentDigest,
        },
      };
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
      const created = await client.call("zo.file.create", {
        parent_path: parent,
        create_parent_folders: true,
        name: inputs.fileName,
        content,
      });
      return {
        id: created.id,
        outs: {
          ...inputs,
          parentPath: parent,
          fileId: created.id,
          filePath: fullPath,
          contentDigest,
        },
      };
    }
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const meta = await client.call("zo.file.get_metadata", { file_id: id });
      if (meta?.deleted_at) return {};
      const readRes = await client.call("zo.file.read", { file_id: id, format: "text" });
      const liveContent =
        typeof readRes?.content === "string"
          ? readRes.content
          : String(readRes?.content?.text ?? readRes?.text ?? "");
      const refreshed = stripUndefined({
        ...props,
        fileId: meta.id,
        filePath: meta.path || props?.filePath,
        content: liveContent,
        contentDigest: sha256Hex(liveContent),
      });
      return { id: meta.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, _olds, news) {
    const { client } = await getZoClient(news.auth);
    const parent = String(news.parentPath).replace(/\/+$/, "");
    const fullPath = `${parent}/${news.fileName}`;
    const content = String(news.content ?? "");
    if (!news.preserveIfModified) {
      const existing = await client.call("zo.file.get_metadata", { file_id: id });
      await client.call("zo.file.update", {
        file_id: id,
        content,
        expected_revision: existing.revision,
      });
    }
    return {
      outs: {
        ...news,
        parentPath: parent,
        fileId: id,
        filePath: fullPath,
        contentDigest: sha256Hex(content),
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const meta = await client.call("zo.file.get_metadata", { file_id: id });
      let nextRev = meta.revision;
      if (!meta?.deleted_at) {
        const delRes = await client.call("zo.file.delete", {
          file_id: id,
          expected_revision: meta.revision,
        });
        nextRev = delRes?.revision ?? delRes?.file?.revision ?? meta.revision + 1;
      }
      if (props.purgeOnDelete !== false) {
        try {
          await client.call("zo.file.purge", {
            file_id: id,
            expected_revision: nextRev,
          });
        } catch {
          // Fall back to looking up exact revision in trash
          try {
            const trashed = await client.call("zo.trash.list", {}, { query: { limit: 100 } });
            const item = (trashed?.files || trashed?.items || []).find((f: any) => f.id === id);
            if (item) {
              await client.call("zo.file.purge", {
                file_id: id,
                expected_revision: item.revision,
              });
            }
          } catch {
            // Ignore if already purged
          }
        }
      }
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoKnowledgeFile extends pulumi.dynamic.Resource {
  declare public readonly fileId: pulumi.Output<string>;
  declare public readonly filePath: pulumi.Output<string>;
  declare public readonly contentDigest: pulumi.Output<string>;

  constructor(name: string, args: ZoKnowledgeFileArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      knowledgeFileProvider,
      name,
      { fileId: undefined, filePath: undefined, contentDigest: undefined, ...args },
      opts,
      "zo",
      "KnowledgeFile",
    );
  }
}
