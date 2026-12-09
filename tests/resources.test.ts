import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { GscApiClient } from "../src/api-client.js";
import { SiteResolver } from "../src/site-resolver.js";
import { registerResources, sitemapsResourceUri } from "../src/resources.js";

type ReadResult = { contents: Array<{ uri: string; mimeType: string; text: string }> };
type StaticHandler = (uri: URL, ctx: unknown) => Promise<ReadResult>;
type TemplateHandler = (uri: URL, variables: Record<string, string | string[]>, ctx: unknown) => Promise<ReadResult>;

const SITES = [
  { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" },
  { siteUrl: "https://www.example.com/", permissionLevel: "siteFullUser" },
  { siteUrl: "https://www.example.com/de/", permissionLevel: "siteRestrictedUser" },
  {
    siteUrl: "sc-creator-profile:tiktok.com/user/xyz",
    permissionLevel: "siteOwner",
    platformProperty: { platform: "tiktok", handle: "@xyz" },
  },
];

const SITEMAPS = {
  sitemap: [
    {
      path: "https://www.example.com/sitemap.xml",
      isPending: false,
      isSitemapsIndex: false,
      type: "sitemap",
      warnings: "0",
      errors: "0",
      contents: [{ type: "web", submitted: "10", indexed: "8" }],
    },
  ],
};

/** Fake Google backend: the site list and one sitemap list, both by URL. */
function mockGoogle() {
  const mockFetch = vi.fn().mockImplementation(async (url: string) => {
    const body = url.endsWith("/sites") ? { siteEntry: SITES } : SITEMAPS;
    return { ok: true, text: async () => JSON.stringify(body) };
  });
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

describe("MCP resources", () => {
  let template: ResourceTemplate;
  let readSites: StaticHandler;
  let readSitemaps: TemplateHandler;
  let log: ReturnType<typeof vi.fn<(msg: string) => void>>;

  beforeEach(() => {
    const client = new GscApiClient(async () => "ya29.mock-token");
    const resolver = new SiteResolver(client);
    const server = new McpServer({ name: "test", version: "0.0.1" });

    const original = server.registerResource.bind(server);
    vi.spyOn(server, "registerResource").mockImplementation(
      // @ts-expect-error - simplified mock
      (name: string, uriOrTemplate: string | ResourceTemplate, config: unknown, handler: unknown) => {
        if (typeof uriOrTemplate === "string") {
          readSites = handler as StaticHandler;
        } else {
          template = uriOrTemplate;
          readSitemaps = handler as TemplateHandler;
        }
        // @ts-expect-error - simplified mock
        return original(name, uriOrTemplate, config, handler);
      },
    );

    log = vi.fn<(msg: string) => void>();
    registerResources(server, client, resolver, log);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sitemapsResourceUri percent-encodes the property URL", () => {
    expect(sitemapsResourceUri("sc-domain:example.com")).toBe("sitemaps://sc-domain%3Aexample.com");
    expect(sitemapsResourceUri("https://www.example.com/")).toBe("sitemaps://https%3A%2F%2Fwww.example.com%2F");
  });

  it("lists one sitemaps URI per property that is a valid URI and matches the template", async () => {
    mockGoogle();
    const { resources } = await template.listCallback!({} as never);

    expect(resources.map((r) => r.uri)).toEqual(SITES.map((s) => sitemapsResourceUri(s.siteUrl)));
    for (const r of resources) {
      expect(() => new URL(r.uri)).not.toThrow();
      expect(template.uriTemplate.match(r.uri)).not.toBeNull();
    }
    expect(resources[0].name).toBe("Sitemaps for sc-domain:example.com");
  });

  it.each(SITES.map((s) => s.siteUrl))("reads the listed URI of %s and queries that property", async (siteUrl) => {
    const mockFetch = mockGoogle();
    const uri = sitemapsResourceUri(siteUrl);
    const variables = template.uriTemplate.match(uri)!;

    const result = await readSitemaps(new URL(uri), variables, {});

    const requested = mockFetch.mock.calls.map(([url]) => url as string);
    expect(requested).toContain(
      `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/sitemaps`,
    );
    const sitemaps = JSON.parse(result.contents[0].text) as Array<Record<string, unknown>>;
    expect(sitemaps).toHaveLength(1);
    expect(sitemaps[0]).toMatchObject({ path: "https://www.example.com/sitemap.xml", submitted: 10, indexed: 8, indexRate: "80%" });
    expect(result.contents[0].uri).toBe(new URL(uri).href);
    expect(log).not.toHaveBeenCalled();
  });

  it("resolves a bare domain in the URI to the best matching property", async () => {
    const mockFetch = mockGoogle();
    const uri = "sitemaps://example.com";

    await readSitemaps(new URL(uri), template.uriTemplate.match(uri)!, {});

    expect(mockFetch.mock.calls.map(([url]) => url as string)).toContain(
      "https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps",
    );
  });

  it("returns the error as content and logs it when the API call fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (url: string) =>
      url.endsWith("/sites")
        ? { ok: true, text: async () => JSON.stringify({ siteEntry: SITES }) }
        : { ok: false, status: 500, headers: new Headers(), text: async () => JSON.stringify({ error: { message: "Backend down" } }) },
    ));
    const uri = sitemapsResourceUri("sc-domain:example.com");

    const result = await readSitemaps(new URL(uri), template.uriTemplate.match(uri)!, {});

    expect(JSON.parse(result.contents[0].text).error).toContain("Backend down");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Backend down"));
  });

  it("completes the site_url variable from the property list", async () => {
    mockGoogle();
    const complete = template.completeCallback("site_url")!;
    expect(await complete("WWW")).toEqual(["https://www.example.com/", "https://www.example.com/de/"]);
  });

  it("sites://list returns every property, with platform details where present", async () => {
    mockGoogle();
    const result = await readSites(new URL("sites://list"), {});

    expect(JSON.parse(result.contents[0].text)).toEqual([
      { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" },
      { siteUrl: "https://www.example.com/", permissionLevel: "siteFullUser" },
      { siteUrl: "https://www.example.com/de/", permissionLevel: "siteRestrictedUser" },
      {
        siteUrl: "sc-creator-profile:tiktok.com/user/xyz",
        permissionLevel: "siteOwner",
        platformProperty: { platform: "tiktok", handle: "@xyz" },
      },
    ]);
  });
});
