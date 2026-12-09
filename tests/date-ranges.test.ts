import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { GscApiClient } from "../src/api-client.js";
import { SiteResolver } from "../src/site-resolver.js";
import { registerSearchAnalyticsTool, resolveDateRange } from "../src/tools/search-analytics.js";
import { registerPerformanceSummaryTool } from "../src/tools/performance-summary.js";
import { addDays } from "../src/util.js";

type Handler = (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>;

const mockCtx = { mcpReq: { signal: undefined as unknown as AbortSignal } };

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

function mockApi() {
  const mockFetch = vi.fn().mockImplementation(async () => ({
    ok: true,
    text: async () => JSON.stringify({ rows: [{ clicks: 10, impressions: 100, ctr: 0.1, position: 5 }] }),
  }));
  vi.stubGlobal("fetch", mockFetch);
  return mockFetch;
}

function ranges(mockFetch: ReturnType<typeof vi.fn>): Array<[string, string]> {
  return mockFetch.mock.calls.map(([, init]) => {
    const body = JSON.parse(init.body) as { startDate: string; endDate: string };
    return [body.startDate, body.endDate];
  });
}

function parseResult(result: unknown): Record<string, unknown> {
  return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
}

function dayCount(start: string, end: string): number {
  return Math.round((Date.parse(end) - Date.parse(start)) / 86400000) + 1;
}

// "Today" is 2026-12-09. Data for 12-07 to 12-09 is not final yet.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("addDays", () => {
  it("shifts dates across month and year boundaries", () => {
    expect(addDays("2026-12-06", -27)).toBe("2026-11-09");
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
  });
});

describe("resolveDateRange", () => {
  it("defaults to the last 28 complete days, ending 3 days ago", () => {
    const { start, end } = resolveDateRange(undefined, undefined);
    expect({ start, end }).toEqual({ start: "2026-11-09", end: "2026-12-06" });
    expect(dayCount(start, end)).toBe(28);
  });

  it("treats data_state 'final' like the default", () => {
    expect(resolveDateRange(undefined, undefined, "final")).toEqual({ start: "2026-11-09", end: "2026-12-06" });
  });

  it.each(["all", "hourly_all"] as const)("ends today when fresh data is requested (%s)", (dataState) => {
    expect(resolveDateRange(undefined, undefined, dataState)).toEqual({ start: "2026-11-12", end: "2026-12-09" });
  });

  it("keeps explicit dates untouched", () => {
    expect(resolveDateRange("2026-01-01", "2026-12-09")).toEqual({ start: "2026-01-01", end: "2026-12-09" });
  });

  it("with only an end date goes back 28 days from it", () => {
    expect(resolveDateRange(undefined, "2026-10-31")).toEqual({ start: "2026-10-04", end: "2026-10-31" });
  });

  it("with only a start date ends 3 days ago", () => {
    expect(resolveDateRange("2026-11-01", undefined)).toEqual({ start: "2026-11-01", end: "2026-12-06" });
  });

  it("with only a recent start date ends today instead of before the start", () => {
    expect(resolveDateRange("2026-12-08", undefined)).toEqual({ start: "2026-12-08", end: "2026-12-09" });
  });
});

describe("get_search_analytics default dates", () => {
  let handler: Handler;
  beforeEach(() => {
    handler = captureHandler((s, c, r) => registerSearchAnalyticsTool(s, c, r, z.string()));
  });

  it("queries 28 complete days and says so in the summary", async () => {
    const mockFetch = mockApi();
    const parsed = parseResult(await handler({ site_url: "example.com" }, mockCtx));

    expect(ranges(mockFetch)).toEqual([["2026-11-09", "2026-12-06"]]);
    expect(parsed.dateRange).toEqual({ start: "2026-11-09", end: "2026-12-06" });
    expect(parsed._summary).toMatch(/^28 days: /);
  });

  it("compares two complete, equally long periods by default", async () => {
    const mockFetch = mockApi();
    const parsed = parseResult(await handler({ site_url: "example.com", compare_period: "previous_period" }, mockCtx));

    expect(ranges(mockFetch)).toEqual([
      ["2026-11-09", "2026-12-06"],
      ["2026-10-12", "2026-11-08"],
    ]);
    expect(parsed.currentPeriod).toEqual({ start: "2026-11-09", end: "2026-12-06" });
    expect(parsed.previousPeriod).toEqual({ start: "2026-10-12", end: "2026-11-08" });
  });

  it("reaches up to today with data_state 'all'", async () => {
    const mockFetch = mockApi();
    await handler({ site_url: "example.com", data_state: "all" }, mockCtx);
    expect(ranges(mockFetch)).toEqual([["2026-11-12", "2026-12-09"]]);
  });
});

describe("get_performance_summary periods", () => {
  let handler: Handler;
  beforeEach(() => {
    handler = captureHandler((s, c, r) => registerPerformanceSummaryTool(s, c, r, z.string()));
  });

  it.each([
    ["7d", 7, ["2026-11-30", "2026-12-06"], ["2026-11-23", "2026-11-29"]],
    ["28d", 28, ["2026-11-09", "2026-12-06"], ["2026-10-12", "2026-11-08"]],
    ["90d", 90, ["2026-09-08", "2026-12-06"], ["2026-06-10", "2026-09-07"]],
  ] as const)("%s: two back-to-back periods of exactly %i complete days", async (period, days, current, previous) => {
    const mockFetch = mockApi();
    const parsed = parseResult(await handler({ site_url: "example.com", period }, mockCtx));

    // current totals, previous totals, top queries of the current period
    expect(ranges(mockFetch)).toEqual([current, previous, current]);
    expect(dayCount(current[0], current[1])).toBe(days);
    expect(dayCount(previous[0], previous[1])).toBe(days);
    expect(parsed.period).toEqual({
      label: period,
      current: { start: current[0], end: current[1] },
      previous: { start: previous[0], end: previous[1] },
    });
    expect(parsed._summary).toMatch(new RegExp(`^${days}-day summary: `));
  });

  it("defaults to 28 days", async () => {
    const mockFetch = mockApi();
    await handler({ site_url: "example.com" }, mockCtx);
    expect(ranges(mockFetch)[0]).toEqual(["2026-11-09", "2026-12-06"]);
  });
});
