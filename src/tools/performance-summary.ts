import { z } from "zod";
import type { ZodTypeAny } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { GscApiClient } from "../api-client.js";
import type { SiteResolver } from "../site-resolver.js";
import type { SearchAnalyticsResponse } from "../types.js";
import {
  toolResult,
  toolError,
  encodeSiteUrl,
  resolveSiteUrl,
  daysAgo,
  addDays,
  FINAL_DATA_LAG_DAYS,
  roundMetrics,
  positionDelta,
  validateScope,
  formatNum,
  pctChange,
} from "../util.js";
import type { Metrics } from "../util.js";
import { SEARCH_TYPES, PERFORMANCE_SCOPES } from "../types.js";

const PERIOD_DAYS: Record<string, number> = { "7d": 7, "28d": 28, "90d": 90 };

export function registerPerformanceSummaryTool(
  server: McpServer,
  client: GscApiClient,
  resolver: SiteResolver,
  completableSiteUrl: ZodTypeAny,
) {
  server.registerTool("get_performance_summary", {
    title: "Performance Summary",
    description: [
      "Get a quick performance overview for a site: aggregated metrics for the current period,",
      "automatic comparison with the previous period (same length), and top 10 queries by clicks.",
      "Both periods cover complete days only: the current period ends 3 days ago, because newer data is not final yet. The exact dates are returned in 'period'.",
      "Discover, Google News and the generative AI scope have no query data and no average position, so top_queries and position are omitted there.",
      "One call instead of multiple get_search_analytics calls. Ideal for 'how is the site doing?' questions.",
      "Set scope to 'generativeAi' for performance in generative AI features only (data from 2026-05-18).",
    ].join(" "),
    inputSchema: z.object({
      site_url: completableSiteUrl,
      period: z
        .enum(["7d", "28d", "90d"])
        .describe("Time period to summarize. Default: '28d'.")
        .optional(),
      search_type: z
        .enum(SEARCH_TYPES)
        .describe("Search type to filter by. Default: 'web'. 'webMultimodal': Google Lens, Circle to Search and image uploads.")
        .optional(),
      scope: z
        .enum(PERFORMANCE_SCOPES)
        .describe("'overall' (default) or 'generativeAi' (generative AI features only; search_type web, webMultimodal or discover).")
        .optional(),
    }),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async ({ site_url, period, search_type, scope }, { mcpReq: { signal } }) => {
    try {
      validateScope(scope, search_type);
      // Discover, Google News and the generative AI scope report neither queries nor an average position.
      const hasQueryData = scope !== "generativeAi" && search_type !== "discover" && search_type !== "googleNews";
      const { siteUrl, resolvedNote } = await resolveSiteUrl(resolver, site_url as string);
      const days = PERIOD_DAYS[period ?? "28d"];
      // Two back-to-back periods of exactly `days` days, both made of days whose data is final.
      const endDate = daysAgo(FINAL_DATA_LAG_DAYS);
      const startDate = addDays(endDate, -(days - 1));
      const prevEndDate = addDays(startDate, -1);
      const prevStartDate = addDays(prevEndDate, -(days - 1));

      const endpoint = `/sites/${encodeSiteUrl(siteUrl)}/searchAnalytics/query`;

      const buildBody = (start: string, end: string, dims?: string[], limit?: number): Record<string, unknown> => {
        const body: Record<string, unknown> = {
          startDate: start,
          endDate: end,
        };
        if (dims) body.dimensions = dims;
        if (search_type) body.type = search_type;
        if (scope) body.scope = scope;
        if (limit) body.rowLimit = limit;
        return body;
      };

      const [currentData, previousData, topQueriesData] = await Promise.all([
        client.post<SearchAnalyticsResponse>(endpoint, buildBody(startDate, endDate), signal),
        client.post<SearchAnalyticsResponse>(endpoint, buildBody(prevStartDate, prevEndDate), signal),
        hasQueryData
          ? client.post<SearchAnalyticsResponse>(endpoint, buildBody(startDate, endDate, ["query"], 10), signal)
          : Promise.resolve<SearchAnalyticsResponse>({}),
      ]);

      const zeroMetrics: Metrics = { clicks: 0, impressions: 0, ctr: 0, ...(hasQueryData ? { position: 0 } : {}) };
      const current = roundMetrics(currentData.rows?.[0] ?? zeroMetrics);
      const previous = roundMetrics(previousData.rows?.[0] ?? zeroMetrics);

      const posDelta = positionDelta(current, previous);
      const delta: Metrics = {
        clicks: current.clicks - previous.clicks,
        impressions: current.impressions - previous.impressions,
        ctr: Math.round((current.ctr - previous.ctr) * 10000) / 10000,
        ...(posDelta === undefined ? {} : { position: posDelta }),
      };

      const delta_pct = {
        clicks: pctChange(current.clicks, previous.clicks),
        impressions: pctChange(current.impressions, previous.impressions),
        ctr: pctChange(current.ctr, previous.ctr),
        ...(current.position === undefined || previous.position === undefined
          ? {}
          : { position: pctChange(current.position, previous.position) }),
      };

      const top_queries = (topQueriesData.rows ?? []).map((r) => ({
        query: r.keys?.[0] ?? "",
        ...roundMetrics(r),
      }));

      const topQuery = top_queries[0];
      const topQueryNote = topQuery ? ` Top query: '${topQuery.query}' (${formatNum(topQuery.clicks)} clicks).` : "";
      const _summary = `${days}-day summary: ${formatNum(current.clicks)} clicks (${delta_pct.clicks}), ${formatNum(current.impressions)} impressions (${delta_pct.impressions}), ${(current.ctr * 100).toFixed(1)}% CTR${current.position === undefined ? "" : `, avg pos ${current.position}`}.${topQueryNote}`;

      return toolResult({
        ...(resolvedNote ? { _resolved: resolvedNote } : {}),
        site: siteUrl,
        ...(scope ? { scope } : {}),
        period: {
          label: period ?? "28d",
          current: { start: startDate, end: endDate },
          previous: { start: prevStartDate, end: prevEndDate },
        },
        current,
        previous,
        delta,
        delta_pct,
        ...(hasQueryData ? { top_queries } : {}),
        _summary,
      });
    } catch (e) {
      return toolError(e);
    }
  });
}
