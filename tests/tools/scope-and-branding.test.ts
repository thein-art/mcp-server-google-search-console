import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { GscApiClient } from "../../src/api-client.js";
import { SiteResolver } from "../../src/site-resolver.js";
import { registerSearchAnalyticsTool } from "../../src/tools/search-analytics.js";
import { registerPerformanceSummaryTool } from "../../src/tools/performance-summary.js";

type Handler = (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>;

const mockCtx = { mcpReq: { signal: undefined as unknown as AbortSignal } };

function mockApiSequence(...responses: unknown[]) {
  let callIndex = 0;
  const mockFetch = vi.fn().mockImplementation(async () => ({
    ok: true,
    text: async () => JSON.stringify(responses[callIndex++] ?? {}),
  }));
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

function parseBody(mockFetch: ReturnType<typeof vi.fn>, callIndex = 0): Record<string, unknown> {
  return JSON.parse(mockFetch.mock.calls[callIndex][1].body);
}

function parseResult(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
}

function errorText(result: unknown): string {
  const r = result as { isError?: boolean; content: Array<{ text: string }> };
  expect(r.isError).toBe(true);
  return r.content[0].text;
}

/** Register a tool on a fresh server and capture its handler. */
function captureHandler(register: (server: McpServer, client: GscApiClient, resolver: SiteResolver) => void): Handler {
  const client = new GscApiClient(async () => "ya29.mock-token");
  const resolver = new SiteResolver(client);
  vi.spyOn(resolver, "resolve").mockResolvedValue({ siteUrl: "sc-domain:example.com", resolved: false });

  const server = new McpServer({ name: "test", version: "0.0.1" });
  let captured: Handler | undefined;
  const original = server.registerTool.bind(server);
  vi.spyOn(server, "registerTool").mockImplementation(
    // @ts-expect-error - simplified mock
    (name: string, config: unknown, handler: Handler) => {
      captured = handler;
      return original(name, config, handler);
    },
  );
  register(server, client, resolver);
  return captured!;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("get_search_analytics: generative AI scope", () => {
  let handler: Handler;
  beforeEach(() => {
    handler = captureHandler((s, c, r) => registerSearchAnalyticsTool(s, c, r, z.string()));
  });

  it("sends scope in the request body and returns rows without position", async () => {
    const mockFetch = mockApiSequence({
      rows: [{ keys: ["https://example.com/a"], clicks: 12, impressions: 400, ctr: 0.03 }],
      responseAggregationType: "byPage",
    });

    const parsed = parseResult(await handler({
      site_url: "example.com",
      start_date: "2026-11-01",
      end_date: "2026-11-30",
      scope: "generativeAi",
      dimensions: ["page"],
    }, mockCtx));

    expect(parseBody(mockFetch).scope).toBe("generativeAi");
    expect(parsed.scope).toBe("generativeAi");
    expect(parsed.rows).toEqual([{ keys: ["https://example.com/a"], clicks: 12, impressions: 400, ctr: 0.03 }]);
  });

  it("omits scope from the request when not set", async () => {
    const mockFetch = mockApiSequence({ rows: [] });
    await handler({ site_url: "example.com" }, mockCtx);
    expect(parseBody(mockFetch)).not.toHaveProperty("scope");
  });

  it("summarizes an aggregated row without position", async () => {
    mockApiSequence({ rows: [{ clicks: 50, impressions: 1000, ctr: 0.05 }] });
    const parsed = parseResult(await handler({
      site_url: "example.com", start_date: "2026-11-01", end_date: "2026-11-30", scope: "generativeAi",
    }, mockCtx));
    expect(parsed._summary).toBe("30 days: 50 clicks, 1,000 impressions, 5.0% CTR.");
  });

  it("returns an empty result when the property has no generative AI impressions", async () => {
    mockApiSequence({});
    const parsed = parseResult(await handler({ site_url: "example.com", scope: "generativeAi" }, mockCtx));
    expect(parsed.rows).toEqual([]);
    expect(parsed.rowCount).toBe(0);
  });

  it.each(["web", "webMultimodal", "discover"])("allows scope generativeAi with search_type %s", async (type) => {
    const mockFetch = mockApiSequence({ rows: [] });
    const result = await handler({ site_url: "example.com", scope: "generativeAi", search_type: type }, mockCtx);
    expect((result as { isError?: boolean }).isError).toBeUndefined();
    expect(parseBody(mockFetch).type).toBe(type);
  });

  it.each(["image", "video", "news", "googleNews"])("rejects scope generativeAi with search_type %s", async (type) => {
    const mockFetch = mockApiSequence({ rows: [] });
    const text = errorText(await handler({ site_url: "example.com", scope: "generativeAi", search_type: type }, mockCtx));
    expect(text).toContain("scope 'generativeAi' is not supported");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["the query dimension", { dimensions: ["query"] }],
    ["filter_query", { filter_query: "shoes" }],
    ["a generic query filter", { dimensions: ["page"], filters: [{ dimension: "query", operator: "contains", expression: "shoes" }] }],
  ])("rejects scope generativeAi with %s before calling the API", async (_label, args) => {
    const mockFetch = mockApiSequence({});
    const text = errorText(await handler({ site_url: "example.com", scope: "generativeAi", ...args }, mockCtx));
    expect(text).toContain("scope 'generativeAi' has no query-level data");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("with scope generativeAi, filter_page adds the page dimension and is sent to the API", async () => {
    const mockFetch = mockApiSequence({ rows: [{ keys: ["https://example.com/blog/a"], clicks: 3, impressions: 90, ctr: 0.0333 }] });
    const parsed = parseResult(await handler({ site_url: "example.com", scope: "generativeAi", filter_page: "/blog/" }, mockCtx));
    expect(parseBody(mockFetch)).toMatchObject({
      scope: "generativeAi",
      dimensions: ["page"],
      dimensionFilterGroups: [{ groupType: "and", filters: [{ dimension: "page", operator: "contains", expression: "/blog/" }] }],
    });
    expect(parsed.rowCount).toBe(1);
  });

  it("still allows the query dimension for the overall scope", async () => {
    const mockFetch = mockApiSequence({ rows: [] });
    await handler({ site_url: "example.com", scope: "overall", dimensions: ["query"] }, mockCtx);
    expect(parseBody(mockFetch)).toMatchObject({ scope: "overall", dimensions: ["query"] });
  });

  it("aggregates by week without inventing a position", async () => {
    mockApiSequence({
      rows: [
        { keys: ["2026-11-02"], clicks: 1, impressions: 10, ctr: 0.1 },
        { keys: ["2026-11-03"], clicks: 3, impressions: 30, ctr: 0.1 },
      ],
    });
    const parsed = parseResult(await handler({
      site_url: "example.com", start_date: "2026-11-02", end_date: "2026-11-08",
      scope: "generativeAi", dimensions: ["date"], date_granularity: "weekly",
    }, mockCtx));
    expect(parsed.rows).toEqual([{ keys: ["2026-11-02"], clicks: 4, impressions: 40, ctr: 0.1 }]);
  });

  it("compares periods without a position delta", async () => {
    mockApiSequence(
      { rows: [{ keys: ["https://example.com/a"], clicks: 10, impressions: 100, ctr: 0.1 }] },
      { rows: [{ keys: ["https://example.com/a"], clicks: 4, impressions: 80, ctr: 0.05 }] },
    );
    const parsed = parseResult(await handler({
      site_url: "example.com", start_date: "2026-11-01", end_date: "2026-11-30",
      scope: "generativeAi", dimensions: ["page"], compare_period: "previous_period",
    }, mockCtx));
    const row = (parsed.rows as Array<{ delta: Record<string, number> }>)[0];
    expect(row.delta).toEqual({ clicks: 6, impressions: 20, ctr: 0.05 });
    expect(parsed.scope).toBe("generativeAi");
  });
});

describe("get_search_analytics: webMultimodal and brandedClassification", () => {
  let handler: Handler;
  beforeEach(() => {
    handler = captureHandler((s, c, r) => registerSearchAnalyticsTool(s, c, r, z.string()));
  });

  it("passes search_type webMultimodal as type", async () => {
    const mockFetch = mockApiSequence({ rows: [] });
    await handler({ site_url: "example.com", search_type: "webMultimodal" }, mockCtx);
    expect(parseBody(mockFetch).type).toBe("webMultimodal");
  });

  it("turns filter_branded into an equals filter", async () => {
    const mockFetch = mockApiSequence({ rows: [] });
    await handler({ site_url: "example.com", filter_branded: "NON_BRANDED" }, mockCtx);
    expect(parseBody(mockFetch).dimensionFilterGroups).toEqual([
      { groupType: "and", filters: [{ dimension: "brandedClassification", operator: "equals", expression: "NON_BRANDED" }] },
    ]);
  });

  it("accepts brandedClassification as a dimension", async () => {
    const mockFetch = mockApiSequence({
      rows: [
        { keys: ["BRANDED"], clicks: 70, impressions: 500, ctr: 0.14, position: 1.4 },
        { keys: ["NON_BRANDED"], clicks: 30, impressions: 2500, ctr: 0.012, position: 14.2 },
      ],
    });
    const parsed = parseResult(await handler({ site_url: "example.com", dimensions: ["brandedClassification"] }, mockCtx));
    expect(parseBody(mockFetch).dimensions).toEqual(["brandedClassification"]);
    expect(parsed.rowCount).toBe(2);
  });

  it("rejects filter_branded together with filter_query", async () => {
    const mockFetch = mockApiSequence({ rows: [] });
    const text = errorText(await handler({ site_url: "example.com", filter_branded: "BRANDED", filter_query: "shoes" }, mockCtx));
    expect(text).toContain("cannot be combined with a query filter");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("rejects the brandedClassification dimension together with a query filter", async () => {
    mockApiSequence({ rows: [] });
    const text = errorText(await handler({
      site_url: "example.com",
      dimensions: ["brandedClassification"],
      filters: [{ dimension: "query", operator: "contains", expression: "shoes" }],
    }, mockCtx));
    expect(text).toContain("cannot be combined with a query filter");
  });

  it("rejects brandedClassification filters with another operator or value", async () => {
    mockApiSequence({ rows: [] });
    const wrongOperator = errorText(await handler({
      site_url: "example.com",
      filters: [{ dimension: "brandedClassification", operator: "contains", expression: "BRANDED" }],
    }, mockCtx));
    const wrongValue = errorText(await handler({
      site_url: "example.com",
      filters: [{ dimension: "brandedClassification", operator: "equals", expression: "branded" }],
    }, mockCtx));
    expect(wrongOperator).toContain("only support operator 'equals'");
    expect(wrongValue).toContain("only support operator 'equals'");
  });
});

describe("get_performance_summary: scope and position-less data", () => {
  let handler: Handler;
  beforeEach(() => {
    handler = captureHandler((s, c, r) => registerPerformanceSummaryTool(s, c, r, z.string()));
  });

  it("with scope generativeAi sends two requests, no top queries and no position", async () => {
    const mockFetch = mockApiSequence(
      { rows: [{ clicks: 40, impressions: 1000, ctr: 0.04 }] },
      { rows: [{ clicks: 20, impressions: 800, ctr: 0.025 }] },
    );
    const parsed = parseResult(await handler({ site_url: "example.com", scope: "generativeAi" }, mockCtx));

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(parseBody(mockFetch, 0).scope).toBe("generativeAi");
    expect(parseBody(mockFetch, 1).scope).toBe("generativeAi");
    expect(parsed.scope).toBe("generativeAi");
    expect(parsed).not.toHaveProperty("top_queries");
    expect(parsed.current).toEqual({ clicks: 40, impressions: 1000, ctr: 0.04 });
    expect(parsed.delta).toEqual({ clicks: 20, impressions: 200, ctr: 0.015 });
    expect(parsed.delta_pct).not.toHaveProperty("position");
    expect(parsed._summary).toBe("28-day summary: 40 clicks (+100%), 1,000 impressions (+25%), 4.0% CTR.");
  });

  it("with scope generativeAi and no data reports zeros without position", async () => {
    mockApiSequence({}, {});
    const parsed = parseResult(await handler({ site_url: "example.com", scope: "generativeAi" }, mockCtx));
    expect(parsed.current).toEqual({ clicks: 0, impressions: 0, ctr: 0 });
  });

  it.each(["discover", "googleNews"])("for %s requests no query breakdown and omits position", async (search_type) => {
    const mockFetch = mockApiSequence(
      { rows: [{ clicks: 5, impressions: 100, ctr: 0.05 }] },
      { rows: [{ clicks: 5, impressions: 100, ctr: 0.05 }] },
    );
    const parsed = parseResult(await handler({ site_url: "example.com", search_type }, mockCtx));

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(parseBody(mockFetch, 0)).not.toHaveProperty("dimensions");
    expect(parseBody(mockFetch, 1)).not.toHaveProperty("dimensions");
    expect(parsed).not.toHaveProperty("top_queries");
    expect(parsed.current).not.toHaveProperty("position");
    expect(parsed._summary).toBe("28-day summary: 5 clicks (0%), 100 impressions (0%), 5.0% CTR.");
  });

  it("for webMultimodal keeps top queries and position", async () => {
    const mockFetch = mockApiSequence(
      { rows: [{ clicks: 5, impressions: 100, ctr: 0.05, position: 4.24 }] },
      { rows: [{ clicks: 4, impressions: 100, ctr: 0.04, position: 5.01 }] },
      { rows: [{ keys: ["red shoes"], clicks: 3, impressions: 40, ctr: 0.075, position: 2 }] },
    );
    const parsed = parseResult(await handler({ site_url: "example.com", search_type: "webMultimodal" }, mockCtx));

    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(parseBody(mockFetch, 2)).toMatchObject({ type: "webMultimodal", dimensions: ["query"], rowLimit: 10 });
    expect(parsed.current).toMatchObject({ position: 4.2 });
    expect((parsed.top_queries as Array<{ query: string }>)[0].query).toBe("red shoes");
  });

  it("rejects scope generativeAi with search_type image", async () => {
    const mockFetch = mockApiSequence({});
    const text = errorText(await handler({ site_url: "example.com", scope: "generativeAi", search_type: "image" }, mockCtx));
    expect(text).toContain("scope 'generativeAi' is not supported");
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
