import { z } from "zod";
import { DIMENSIONS, FILTER_OPERATORS, GENERATIVE_AI_SEARCH_TYPES } from "./types.js";
import type { DimensionFilter, PerformanceScope, SearchType } from "./types.js";

// --- Zod Schemas (derived from single source of truth in types.ts) ---

export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD format");

export const siteUrlSchema = z
  .string()
  .min(1)
  .describe(
    "The site to query. Can be a bare domain (e.g. 'artaxo.com'), a full URL ('https://www.artaxo.com/'), or a GSC property ('sc-domain:artaxo.com'). The server auto-resolves to the best matching property.",
  );

export const dimensionsSchema = z
  .array(z.enum(DIMENSIONS))
  .describe("Dimensions to group results by");

export const filterOperatorSchema = z.enum(FILTER_OPERATORS);

export const dimensionFilterSchema = z.object({
  dimension: z.enum(DIMENSIONS),
  operator: filterOperatorSchema,
  expression: z.string(),
});

// --- Date Helpers (UTC-based to avoid timezone issues) ---

function utcDateString(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function today(): string {
  return utcDateString(new Date());
}

export function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return utcDateString(d);
}

/** Shift a YYYY-MM-DD date by a number of days. */
export function addDays(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return utcDateString(d);
}

/**
 * Search Console data is final after about 2-3 days. Default date ranges end this
 * many days ago, so they only cover complete days: a range that reaches up to today
 * has no data for its last days and looks like a drop when compared with an earlier one.
 */
export const FINAL_DATA_LAG_DAYS = 3;

/** Length of the default date range in days. */
export const DEFAULT_RANGE_DAYS = 28;

export function validateDateRange(startDate: string, endDate: string): void {
  if (startDate > endDate) {
    throw new Error(`Invalid date range: start_date (${startDate}) is after end_date (${endDate}).`);
  }
}

// --- MCP Response Helpers ---

export function toolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

export function toolError(e: unknown) {
  const message = e instanceof Error ? e.message : String(e);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

// --- Shared Metrics Helpers ---

export interface Metrics {
  clicks: number;
  impressions: number;
  ctr: number;
  /** Absent where the API returns no position: Discover, Google News, generative AI scope. */
  position?: number;
}

export function roundMetrics(r: Metrics): Metrics {
  return {
    clicks: r.clicks,
    impressions: r.impressions,
    ctr: Math.round(r.ctr * 10000) / 10000,
    ...(typeof r.position === "number" ? { position: Math.round(r.position * 10) / 10 } : {}),
  };
}

/** Position difference, or undefined when either side has no position. */
export function positionDelta(cur: Metrics, prev: Metrics): number | undefined {
  if (cur.position === undefined || prev.position === undefined) return undefined;
  return Math.round((cur.position - prev.position) * 10) / 10;
}

// --- Request validation shared by the search analytics tools ---

/** scope "generativeAi" is only supported for some search types. */
export function validateScope(scope: PerformanceScope | undefined, searchType: SearchType | undefined): void {
  if (scope !== "generativeAi") return;
  const type = searchType ?? "web";
  if (!GENERATIVE_AI_SEARCH_TYPES.includes(type)) {
    throw new Error(
      `scope 'generativeAi' is not supported for search_type '${type}'. Use one of: ${GENERATIVE_AI_SEARCH_TYPES.join(", ")}.`,
    );
  }
}

/** The generative AI scope has no query-level data, neither as a breakdown nor as a filter. */
export function validateGenerativeAiQuery(
  scope: PerformanceScope | undefined,
  dimensions: readonly string[] | undefined,
  filters: readonly DimensionFilter[],
): void {
  if (scope !== "generativeAi") return;
  if ((dimensions ?? []).includes("query") || filters.some((f) => f.dimension === "query")) {
    throw new Error(
      "scope 'generativeAi' has no query-level data: remove the 'query' dimension and any query filter. Break down by page, country, device or date instead.",
    );
  }
}

/** brandedClassification only supports equals BRANDED/NON_BRANDED and no query filter alongside. */
export function validateBrandedClassification(dimensions: readonly string[] | undefined, filters: readonly DimensionFilter[]): void {
  const brandFilters = filters.filter((f) => f.dimension === "brandedClassification");
  for (const f of brandFilters) {
    if (f.operator !== "equals" || (f.expression !== "BRANDED" && f.expression !== "NON_BRANDED")) {
      throw new Error("brandedClassification filters only support operator 'equals' with expression 'BRANDED' or 'NON_BRANDED'.");
    }
  }
  const usesBrand = brandFilters.length > 0 || (dimensions ?? []).includes("brandedClassification");
  if (usesBrand && filters.some((f) => f.dimension === "query")) {
    throw new Error("brandedClassification (as filter or dimension) cannot be combined with a query filter in the same request.");
  }
}

export function formatNum(n: number): string {
  return n.toLocaleString("en-US");
}

export function pctChange(cur: number, prev: number): string {
  if (prev === 0) return cur === 0 ? "0%" : "+∞";
  const pct = ((cur - prev) / prev) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${Math.round(pct * 10) / 10}%`;
}

// --- URL Encoding ---

export function encodeSiteUrl(siteUrl: string): string {
  return encodeURIComponent(siteUrl);
}

// --- Site Resolution ---

import type { SiteResolver } from "./site-resolver.js";

/**
 * Resolve a user-provided site_url to the best matching GSC property.
 * Returns the resolved URL and an optional note for the response.
 */
export async function resolveSiteUrl(
  resolver: SiteResolver,
  input: string,
): Promise<{ siteUrl: string; resolvedNote?: string }> {
  const { siteUrl, resolved } = await resolver.resolve(input);
  const resolvedNote = resolved ? `Resolved "${input}" to "${siteUrl}"` : undefined;
  return { siteUrl, resolvedNote };
}
