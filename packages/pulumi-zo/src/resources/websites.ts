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

export interface ZoWebsiteRouteSpec {
  path: string;
  functionId: string;
  deploymentId: string;
  access?: "authenticated" | "public";
}

export interface ZoWebsiteArgs {
  auth?: pulumi.Input<ZoAuthConfig>;
  slug: pulumi.Input<string>;
  displayName: pulumi.Input<string>;
  description?: pulumi.Input<string>;
  access?: pulumi.Input<"authenticated" | "public">;
  /** Shorthand single-route binding for `/` -> HTTP Function deployment. */
  functionId?: pulumi.Input<string>;
  deploymentId?: pulumi.Input<string>;
  /** Optional explicit list of routes (overrides `functionId`/`deploymentId` shorthand). */
  routes?: pulumi.Input<pulumi.Input<ZoWebsiteRouteSpec>[]>;
  tags?: pulumi.Input<pulumi.Input<string>[]>;
  tag?: pulumi.Input<string>;
  adoptExisting?: pulumi.Input<boolean>;
}

function resolveDesiredRoutes(inputs: Record<string, any>): ZoWebsiteRouteSpec[] {
  const defaultAccess = (inputs.access || "authenticated") as "authenticated" | "public";
  if (Array.isArray(inputs.routes) && inputs.routes.length > 0) {
    return inputs.routes.map((r: any) => ({
      path: r.path,
      functionId: r.functionId,
      deploymentId: r.deploymentId,
      access: r.access || defaultAccess,
    }));
  }
  if (inputs.functionId && inputs.deploymentId) {
    return [
      {
        path: "/",
        functionId: inputs.functionId,
        deploymentId: inputs.deploymentId,
        access: defaultAccess,
      },
    ];
  }
  return [];
}

function extractHostname(site: any): string {
  const custom =
    typeof site.custom_hostname === "string"
      ? site.custom_hostname
      : site.custom_hostname?.hostname;
  return custom || site.generated_hostname || `${site.slug}.zo.site`;
}

async function syncWebsiteRoutes(
  client: any,
  websiteId: string,
  desired: ZoWebsiteRouteSpec[],
): Promise<{ url: string; hostname: string; routeIds: string[] }> {
  const listed = await client.call(
    "zo.website_route.list",
    { website_id: websiteId },
    { query: { limit: 100 } },
  );
  const existingRoutes: any[] = listed?.items || listed?.routes || [];
  const desiredPaths = new Set(desired.map((r) => r.path));

  // Delete routes no longer declared
  for (const r of existingRoutes) {
    if (!desiredPaths.has(r.path)) {
      let curRoute = r;
      if (curRoute.state === "published") {
        curRoute = await client.call("zo.website_route.unpublish", {
          website_id: websiteId,
          route_id: curRoute.id,
          expected_revision: curRoute.revision,
        });
      }
      await client.call("zo.website_route.delete", {
        website_id: websiteId,
        route_id: curRoute.id,
        expected_revision: curRoute.revision,
      });
    }
  }

  const routeIds: string[] = [];
  for (const want of desired) {
    let route = existingRoutes.find((r) => r.path === want.path);
    const target = {
      kind: "function",
      function_id: want.functionId,
      deployment_id: want.deploymentId,
    };

    if (!route) {
      const site = await client.call("zo.website.get", { website_id: websiteId });
      route = await client.call("zo.website_route.create", {
        website_id: websiteId,
        expected_revision: site.revision,
        path: want.path,
        access: want.access || "authenticated",
        target,
      });
      route = await client.call("zo.website_route.publish", {
        website_id: websiteId,
        route_id: route.id,
        expected_revision: route.revision,
      });
    } else {
      const needsUpdate =
        route.target?.function_id !== want.functionId ||
        route.target?.deployment_id !== want.deploymentId ||
        (want.access && route.access !== want.access);
      if (needsUpdate) {
        route = await client.call("zo.website_route.update", {
          website_id: websiteId,
          route_id: route.id,
          expected_revision: route.revision,
          target,
          ...(want.access ? { access: want.access } : {}),
        });
      }
      if (route.state !== "published") {
        route = await client.call("zo.website_route.publish", {
          website_id: websiteId,
          route_id: route.id,
          expected_revision: route.revision,
        });
      }
    }
    routeIds.push(route.id);
  }

  const latest = await client.call("zo.website.get", { website_id: websiteId });
  const hostname = extractHostname(latest);
  return { url: `https://${hostname}/`, hostname, routeIds };
}

const websiteProvider: pulumi.dynamic.ResourceProvider = {
  async diff(_id, olds, news) {
    if (olds.slug !== news.slug) {
      return { changes: true, replaces: ["slug"], deleteBeforeReplace: true };
    }
    const changes =
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      (olds.access || "authenticated") !== (news.access || "authenticated") ||
      stableStringify(resolveDesiredRoutes(olds)) !== stableStringify(resolveDesiredRoutes(news));
    return { changes, stables: ["websiteId", "hostname", "url"] };
  },

  async create(inputs) {
    const { client, workspaceId } = await getZoClient(inputs.auth);
    const tags = normalizeTags(inputs.tags, inputs.tag);
    const access = inputs.access || "authenticated";

    let site: any = null;
    if (inputs.adoptExisting) {
      const listed = await client.call(
        "zo.website.list",
        { workspace_id: workspaceId },
        { query: { limit: 100 } },
      );
      site = (listed?.websites || listed?.items || []).find(
        (w: any) => w.slug === inputs.slug || w.display_name === inputs.displayName,
      );
    }

    if (!site) {
      site = await client.call("zo.website.create", {
        workspace_id: workspaceId,
        slug: inputs.slug,
        display_name: inputs.displayName,
        description: inputs.description || "",
        access,
      });
    }
    if (tags.length > 0) {
      await assignTagsSafe(client, workspaceId, "website", site.id, tags);
    }

    const desiredRoutes = resolveDesiredRoutes(inputs);
    const { url, hostname, routeIds } = await syncWebsiteRoutes(client, site.id, desiredRoutes);
    return {
      id: site.id,
      outs: {
        ...inputs,
        description: inputs.description || "",
        access,
        websiteId: site.id,
        hostname,
        url,
        routeIds,
      },
    };
  },

  async read(id, props) {
    const { client } = await getZoClient(props?.auth);
    try {
      const site = await client.call("zo.website.get", { website_id: id });
      const hostname = extractHostname(site);
      const refreshed = stripUndefined({
        ...props,
        websiteId: site.id,
        slug: site.slug,
        displayName: site.display_name,
        description: site.description || "",
        access: site.access || props?.access || "authenticated",
        hostname,
        url: `https://${hostname}/`,
      });
      return { id: site.id, props: refreshed };
    } catch (err) {
      if (isNotFoundError(err)) return {};
      throw err;
    }
  },

  async update(id, olds, news) {
    const { client } = await getZoClient(news.auth);
    const access = news.access || "authenticated";

    if (
      olds.displayName !== news.displayName ||
      (olds.description || "") !== (news.description || "") ||
      (olds.access || "authenticated") !== access
    ) {
      const cur = await client.call("zo.website.get", { website_id: id });
      await client.call("zo.website.update", {
        website_id: id,
        expected_revision: cur.revision,
        display_name: news.displayName,
        description: news.description || "",
        access,
      });
    }

    const desiredRoutes = resolveDesiredRoutes(news);
    const { url, hostname, routeIds } = await syncWebsiteRoutes(client, id, desiredRoutes);
    return {
      outs: {
        ...news,
        description: news.description || "",
        access,
        websiteId: id,
        hostname,
        url,
        routeIds,
      },
    };
  },

  async delete(id, props) {
    const { client } = await getZoClient(props.auth);
    try {
      const listed = await client.call(
        "zo.website_route.list",
        { website_id: id },
        { query: { limit: 100 } },
      );
      for (const r of listed?.items || listed?.routes || []) {
        let curRoute = r;
        try {
          if (curRoute.state === "published") {
            curRoute = await client.call("zo.website_route.unpublish", {
              website_id: id,
              route_id: curRoute.id,
              expected_revision: curRoute.revision,
            });
          }
          await client.call("zo.website_route.delete", {
            website_id: id,
            route_id: curRoute.id,
            expected_revision: curRoute.revision,
          });
        } catch (routeErr) {
          if (!isNotFoundError(routeErr)) throw routeErr;
        }
      }
      const cur = await client.call("zo.website.get", { website_id: id });
      await client.call("zo.website.delete", {
        website_id: id,
        expected_revision: cur.revision,
      });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
    }
  },
};

export class ZoWebsite extends pulumi.dynamic.Resource {
  declare public readonly websiteId: pulumi.Output<string>;
  declare public readonly hostname: pulumi.Output<string>;
  declare public readonly url: pulumi.Output<string>;
  declare public readonly routeIds: pulumi.Output<string[]>;

  constructor(name: string, args: ZoWebsiteArgs, opts?: pulumi.CustomResourceOptions) {
    super(
      websiteProvider,
      name,
      {
        websiteId: undefined,
        hostname: undefined,
        url: undefined,
        routeIds: undefined,
        ...args,
      },
      opts,
      "zo",
      "Website",
    );
  }
}
