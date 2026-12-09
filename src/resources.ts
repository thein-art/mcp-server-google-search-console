import { ResourceTemplate } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { GscApiClient } from "./api-client.js";
import type { SiteResolver } from "./site-resolver.js";
import type { SiteList, SitemapList } from "./types.js";
import { summarizeSitemap } from "./tools/list-sitemaps.js";
import { encodeSiteUrl, resolveSiteUrl } from "./util.js";

/**
 * URI of the sitemaps resource for a property. The property URL is
 * percent-encoded: "sitemaps://https://example.com/" does not match the
 * single-segment template, and "sitemaps://sc-domain:example.com" is not a
 * valid URI (the part after the colon would be a port).
 */
export function sitemapsResourceUri(siteUrl: string): string {
  return `sitemaps://${encodeURIComponent(siteUrl)}`;
}

function jsonContents(uri: string, data: unknown, pretty = true) {
  return {
    contents: [
      {
        uri,
        mimeType: "application/json",
        text: pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data),
      },
    ],
  };
}

export function registerResources(
  server: McpServer,
  client: GscApiClient,
  resolver: SiteResolver,
  log: (msg: string) => void,
) {
  // sites://list — property auto-discovery
  server.registerResource("gsc_sites", "sites://list", {
    title: "GSC Properties",
    description: "List all Google Search Console properties accessible with the current credentials. Enables LLMs to auto-discover available sites without calling list_sites first.",
    mimeType: "application/json",
    annotations: { audience: ["assistant"], priority: 1.0 },
  }, async () => {
    try {
      const data = await client.get<SiteList>("/sites");
      const sites = (data.siteEntry ?? []).map((s) => ({
        siteUrl: s.siteUrl,
        permissionLevel: s.permissionLevel,
        ...(s.platformProperty ? { platformProperty: s.platformProperty } : {}),
      }));
      return jsonContents("sites://list", sites);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`Resource sites://list error: ${msg}`);
      return jsonContents("sites://list", { error: msg }, false);
    }
  });

  // sitemaps://{site_url} — sitemaps of one property
  server.registerResource(
    "gsc_sitemaps",
    new ResourceTemplate("sitemaps://{site_url}", {
      list: async () => {
        const urls = await resolver.listSiteUrls();
        return {
          resources: urls.map((u) => ({
            uri: sitemapsResourceUri(u),
            name: `Sitemaps for ${u}`,
            mimeType: "application/json",
          })),
        };
      },
      complete: {
        site_url: async (value) => {
          const urls = await resolver.listSiteUrls();
          return urls.filter((u) => u.toLowerCase().includes(value.toLowerCase()));
        },
      },
    }),
    {
      title: "GSC Sitemaps",
      description:
        "List all sitemaps for a Google Search Console property. Returns sitemap health summary with errors, warnings, and index rates. {site_url} is the percent-encoded property (e.g. sitemaps://sc-domain%3Aexample.com) or a bare domain (sitemaps://example.com).",
      mimeType: "application/json",
      annotations: { audience: ["assistant"], priority: 0.5 },
    },
    async (uri, { site_url }) => {
      const raw = Array.isArray(site_url) ? site_url[0] : site_url;
      try {
        // The template variable arrives percent-encoded, exactly as it stands in the URI.
        const requested = decodeURIComponent(raw ?? "");
        const { siteUrl } = await resolveSiteUrl(resolver, requested);
        const data = await client.get<SitemapList>(`/sites/${encodeSiteUrl(siteUrl)}/sitemaps`);
        const sitemaps = (data.sitemap ?? []).map(summarizeSitemap);
        return jsonContents(uri.href, sitemaps);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log(`Resource sitemaps://${raw} error: ${msg}`);
        return jsonContents(uri.href, { error: msg }, false);
      }
    },
  );
}
