"use client";

import { useState, useEffect, useRef } from "react";
import { getLocalDateString } from "@/lib/utils";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useTranslation } from "@/hooks/useTranslation";
import { OverviewHeatmap } from "./OverviewHeatmap";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type UsageRuntimeFilter = 'all' | 'claude_code' | 'codepilot_runtime' | 'codex_runtime' | 'unknown';

interface UsageStatsResponse {
  summary: {
    total_input_tokens: number;
    total_output_tokens: number;
    total_non_cached_input_tokens?: number;
    total_all_tokens?: number;
    total_sessions: number;
    usage_turns: number;
    cache_read_tokens: number | null;
    cache_creation_tokens: number | null;
    uncached_input_tokens: number | null;
    cache_eligible_turns: number;
    cache_rate_complete: boolean;
  };
  available_runtimes?: Array<'claude_code' | 'codepilot_runtime' | 'codex_runtime' | 'unknown'>;
  daily: Array<{
    date: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
    uncached_input_tokens?: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    cohort: 'stable_owner' | 'handoff';
  }>;
}

// Recharts v3 Payload — only the fields we actually read
interface RechartsPayloadItem {
  name?: string | number;
  dataKey?: string | number;
  value?: number;
  color?: string;
  fill?: string;
  payload?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Number formatting helpers
// ---------------------------------------------------------------------------

function formatTokens(n: number): string {
  if (n === 0) return "0";
  if (n < 0) return "-" + formatTokens(-n);

  if (n < 10_000) return n.toLocaleString("en-US");
  if (n < 1_000_000) return (n / 1_000).toFixed(1) + "K";
  if (n < 1_000_000_000) return (n / 1_000_000).toFixed(2) + "M";
  return (n / 1_000_000_000).toFixed(2) + "B";
}

function formatPercent(n: number | undefined): string {
  if (n === undefined || Number.isNaN(n)) return "—";
  if (n === 0) return "0%";
  if (n === 100) return "100%";
  return n.toFixed(1) + "%";
}

/** Short date for chart x-axis: "2/24" */
function shortDate(dateStr: string): string {
  const d = new Date(dateStr + "T00:00:00");
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// ---------------------------------------------------------------------------
// Stable model → color mapping
// ---------------------------------------------------------------------------

const COLOR_PALETTE = [
  "var(--color-chart-1)",
  "var(--color-chart-2)",
  "var(--color-chart-3)",
  "var(--color-chart-4)",
  "var(--color-chart-5)",
];

function getModelColor(_model: string, idx: number): string {
  return COLOR_PALETTE[idx % COLOR_PALETTE.length];
}

// ---------------------------------------------------------------------------
// Chart tooltip (recharts v3 compatible)
// ---------------------------------------------------------------------------

function ChartTooltip({ active, payload, label }: {
  active?: boolean;
  payload?: ReadonlyArray<RechartsPayloadItem>;
  label?: string | number;
}) {
  if (!active || !payload?.length) return null;

  const items = payload.filter((p) => typeof p.value === "number" && p.value > 0);
  if (items.length === 0) return null;

  return (
    <div className="rounded-lg border border-border/50 bg-popover px-3 py-2 text-xs shadow-md">
      <p className="mb-1 font-medium text-popover-foreground">{label}</p>
      {items.map((p, i) => {
        const displayName = String(p.name ?? p.dataKey ?? "unknown");
        const displayColor = p.color || p.fill || "var(--color-chart-1)";
        return (
          <div key={displayName + i} className="flex items-center gap-2 text-popover-foreground/80">
            <span
              className="inline-block h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: displayColor }}
            />
            <span>{displayName}</span>
            <span className="ml-auto font-mono">{formatTokens(p.value ?? 0)}</span>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Day range selector
// ---------------------------------------------------------------------------

const RANGE_OPTIONS = [
  { label: "7D", days: 7 },
  { label: "30D", days: 30 },
  { label: "90D", days: 90 },
  { label: "365D", days: 365 },
] as const;

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function UsageStatsSection() {
  const { t, locale } = useTranslation();
  const [days, setDays] = useState(30);
  const [runtimeFilter, setRuntimeFilter] = useState<UsageRuntimeFilter>('all');
  const [data, setData] = useState<UsageStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    let cancelled = false;
    const params = new URLSearchParams({ days: String(days) });
    if (runtimeFilter !== 'all') {
      params.set('runtime', runtimeFilter);
    }

    fetch(`/api/usage/stats?${params.toString()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        return res.json() as Promise<UsageStatsResponse>;
      })
      .then((json) => {
        if (!cancelled) {
          setData(json);
          setError(null);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(t('usage.loadError')));
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [days, runtimeFilter, t]);

  const handleRangeChange = (nextDays: number) => {
    if (nextDays === days) return;
    setLoading(true);
    setError(null);
    setDays(nextDays);
  };

  const handleRuntimeChange = (nextRuntime: string) => {
    const typed = nextRuntime as UsageRuntimeFilter;
    if (typed === runtimeFilter) return;
    setLoading(true);
    setError(null);
    setRuntimeFilter(typed);
  };

  // Derive daily stacked bar chart grouped genuinely by model (top 4 + "Other"
  // so every series gets its own distinct color from the 5-token palette).
  const { chartData, models } = deriveChartData(
    data?.daily ?? [],
    days,
    (otherCount) => t('usage.otherModels', { count: otherCount }),
  );
  // Derive daily token breakdown (input / output / cache read / cache write)
  const breakdownData = deriveTokenBreakdownData(data?.daily ?? [], days);
  const hasAnyCacheInDaily = breakdownData.some(
    (d) => d.cacheRead > 0 || d.cacheWrite > 0,
  );
  const isZh = locale === 'zh';

  const summary = data?.summary;
  const totalCacheTokens =
    summary !== undefined
    && (summary.cache_read_tokens !== null || summary.cache_creation_tokens !== null)
      ? (summary.cache_read_tokens ?? 0) + (summary.cache_creation_tokens ?? 0)
      : null;
  const hasCacheTokens = totalCacheTokens !== null;

  // Non-overlapping total across input + output + cache read + cache write so
  // "总 Token" is always >= "缓存 Token".
  const totalTokens = summary
    ? (summary.total_all_tokens ?? (summary.total_input_tokens + summary.total_output_tokens + (totalCacheTokens ?? 0)))
    : 0;

  const cacheDenominator =
    summary !== undefined
    && summary.cache_eligible_turns > 0
    && summary.cache_read_tokens !== null
    && summary.uncached_input_tokens !== null
      ? summary.cache_read_tokens + summary.uncached_input_tokens
      : null;
  const cacheRate =
    cacheDenominator !== null && cacheDenominator > 0
      ? ((summary?.cache_read_tokens ?? 0) / cacheDenominator) * 100
      : undefined;

  // Guard against displaying a misleading giant hit-rate headline when only a
  // tiny fraction of turns in the window reported cache fields (e.g. 29/1854).
  const cacheCoverage =
    summary && summary.usage_turns > 0
      ? summary.cache_eligible_turns / summary.usage_turns
      : 0;
  const cacheCoverageLow =
    summary !== undefined
    && summary.cache_eligible_turns > 0
    && cacheCoverage < 0.2;

  const cacheTokensSub = (() => {
    if (!summary || !hasCacheTokens) {
      return summary && summary.usage_turns > 0 ? t('usage.cacheNoData') : undefined;
    }
    const parts: string[] = [];
    if (summary.cache_read_tokens !== null) {
      parts.push(`${t('usage.cacheRead')} ${formatTokens(summary.cache_read_tokens)}`);
    }
    if (summary.cache_creation_tokens !== null) {
      parts.push(`${t('usage.cacheWrite')} ${formatTokens(summary.cache_creation_tokens)}`);
    }
    return parts.join(' · ') || undefined;
  })();

  const cacheHitValue = (() => {
    if (loading) return "–";
    if (cacheCoverageLow) return t('usage.cacheLowCoverage');
    return formatPercent(cacheRate);
  })();

  const cacheHitSub = (() => {
    if (!summary) return undefined;
    if (summary.cache_eligible_turns === 0) {
      return summary.usage_turns > 0 ? t('usage.cacheNoData') : undefined;
    }
    if (cacheCoverageLow && cacheRate !== undefined) {
      return t('usage.cacheLowCoverageSub', {
        reported: summary.cache_eligible_turns,
        total: summary.usage_turns,
        rate: formatPercent(cacheRate),
      });
    }
    if (!summary.cache_rate_complete) {
      return t('usage.cachePartialTurns', {
        reported: summary.cache_eligible_turns,
        total: summary.usage_turns,
      });
    }
    if (summary.cache_read_tokens !== null) {
      return `${t('usage.cacheRead')} ${formatTokens(summary.cache_read_tokens)}`;
    }
    return undefined;
  })();

  const showUnknownRuntimeOption =
    runtimeFilter === 'unknown' || (data?.available_runtimes?.includes('unknown') ?? false);

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      {/* Page title — matches other Settings sub-pages. */}
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t('settings.usage')}</h2>
      </div>

      {/* Controls: Day range selector + Runtime filter */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {RANGE_OPTIONS.map((opt) => (
            <Button
              key={opt.days}
              variant={days === opt.days ? "default" : "secondary"}
              size="sm"
              onClick={() => handleRangeChange(opt.days)}
              className={`px-3 py-1 text-xs font-medium ${
                days !== opt.days ? "text-muted-foreground hover:bg-accent" : ""
              }`}
            >
              {opt.label}
            </Button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">{t('usage.runtimeFilter')}</span>
          <Select value={runtimeFilter} onValueChange={handleRuntimeChange}>
            <SelectTrigger size="sm" className="h-8 min-w-[136px] text-xs" data-testid="usage-runtime-filter">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="all">{t('usage.runtimeAll')}</SelectItem>
              <SelectItem value="claude_code">{t('usage.runtimeClaudeCode')}</SelectItem>
              <SelectItem value="codepilot_runtime">{t('usage.runtimeCodePilot')}</SelectItem>
              <SelectItem value="codex_runtime">{t('usage.runtimeCodex')}</SelectItem>
              {showUnknownRuntimeOption && (
                <SelectItem value="unknown">{t('usage.runtimeUnknown')}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Token & Cache KPI cards (no monetary/cost display) */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="usage-summary-cards">
        <StatCard
          label={t('usage.totalTokens')}
          value={loading ? "–" : formatTokens(totalTokens)}
          sub={
            summary
              ? [
                  `${t('usage.input')} ${formatTokens(summary.total_non_cached_input_tokens ?? summary.total_input_tokens)}`,
                  `${t('usage.output')} ${formatTokens(summary.total_output_tokens)}`,
                  ...(totalCacheTokens !== null && totalCacheTokens > 0
                    ? [`${t('usage.cacheTokens')} ${formatTokens(totalCacheTokens)}`]
                    : []),
                ].join(' · ')
              : undefined
          }
        />
        <StatCard
          label={t('usage.cacheTokens')}
          value={
            loading
              ? "–"
              : totalCacheTokens !== null
                ? formatTokens(totalCacheTokens)
                : "—"
          }
          sub={cacheTokensSub}
        />
        <StatCard
          label={t('usage.cacheHitRate')}
          value={cacheHitValue}
          sub={cacheHitSub}
        />
        <StatCard
          label={t('usage.sessions')}
          value={loading ? "–" : String(summary?.total_sessions ?? 0)}
          sub={
            summary
              ? t('usage.turnsCount', { count: summary.usage_turns })
              : undefined
          }
        />
      </div>

      {/* Bar chart 1 — daily token usage genuinely grouped by model */}
      <div className="rounded-lg border border-border/50 bg-card p-5">
        <h3 className="mb-4 text-sm font-medium">{t('usage.dailyChartByModel')}</h3>

        {loading && (
          <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
            {t('usage.loading')}
          </div>
        )}

        {error && (
          <div className="flex h-64 items-center justify-center text-sm text-status-error-foreground">
            {error}
          </div>
        )}

        {!loading && !error && chartData.length === 0 && (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-muted-foreground">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="32"
              height="32"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="opacity-40"
            >
              <path d="M18 20V10" />
              <path d="M12 20V4" />
              <path d="M6 20v-6" />
            </svg>
            <p className="text-sm">{t('usage.noData')}</p>
            <p className="text-xs">{t('usage.noDataHint')}</p>
          </div>
        )}

        {!loading && !error && chartData.length > 0 && (
          <ResponsiveContainer width="100%" height={280}>
            <BarChart
              data={chartData}
              margin={{ top: 4, right: 4, left: -8, bottom: 0 }}
              barCategoryGap={days > 90 ? 0 : "10%"}
            >
              <CartesianGrid
                strokeDasharray="3 3"
                vertical={false}
                stroke="var(--color-border)"
                opacity={0.5}
              />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }}
                tickLine={false}
                axisLine={false}
              />
              <YAxis
                tickFormatter={formatTokens}
                tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }}
                tickLine={false}
                axisLine={false}
                width={54}
              />
              <Tooltip
                content={(props) => <ChartTooltip {...props} />}
                cursor={{ fill: "var(--color-accent)", opacity: 0.3 }}
              />
              <Legend
                wrapperStyle={{ fontSize: 11, paddingTop: 8 }}
                iconType="circle"
                iconSize={8}
              />
              {models.map((model, idx) => (
                <Bar
                  key={model}
                  name={model}
                  dataKey={model}
                  stackId="tokens"
                  fill={getModelColor(model, idx)}
                  radius={idx === models.length - 1 ? [3, 3, 0, 0] : [0, 0, 0, 0]}
                  maxBarSize={40}
                  isAnimationActive={false}
                />
              ))}
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>

      {/* Bar chart 2 — daily input / output / cache breakdown */}
      <div className="rounded-lg border border-border/50 bg-card p-5">
        <h3 className="mb-4 text-sm font-medium">{t('usage.dailyCacheChart')}</h3>

        {loading && (
          <div className="flex h-48 items-center justify-center text-sm text-muted-foreground">
            {t('usage.loading')}
          </div>
        )}

        {!loading && !error && breakdownData.length === 0 && (
          <div className="flex h-48 flex-col items-center justify-center gap-2 text-muted-foreground">
            <p className="text-sm">{t('usage.noData')}</p>
          </div>
        )}

        {!loading && !error && breakdownData.length > 0 && (
          <ResponsiveContainer width="100%" height={220}>
            <BarChart
              data={breakdownData}
              margin={{ top: 4, right: 4, left: -8, bottom: 0 }}
              barCategoryGap={days > 90 ? 0 : "10%"}
            >
              <CartesianGrid
                strokeDasharray="3 3"
                vertical={false}
                stroke="var(--color-border)"
                opacity={0.5}
              />
              <XAxis
                dataKey="date"
                tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }}
                tickLine={false}
                axisLine={false}
              />
              <YAxis
                tickFormatter={formatTokens}
                tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }}
                tickLine={false}
                axisLine={false}
                width={54}
              />
              <Tooltip
                content={(props) => <ChartTooltip {...props} />}
                cursor={{ fill: "var(--color-accent)", opacity: 0.3 }}
              />
              <Legend
                wrapperStyle={{ fontSize: 11, paddingTop: 8 }}
                iconType="circle"
                iconSize={8}
              />
              <Bar
                name={hasAnyCacheInDaily ? t('usage.uncachedInput') : t('usage.inputTokens')}
                dataKey="input"
                stackId="breakdown"
                fill="var(--color-chart-1)"
                maxBarSize={40}
                isAnimationActive={false}
              />
              <Bar
                name={t('usage.outputTokens')}
                dataKey="output"
                stackId="breakdown"
                fill="var(--color-chart-2)"
                radius={!hasAnyCacheInDaily ? [3, 3, 0, 0] : [0, 0, 0, 0]}
                maxBarSize={40}
                isAnimationActive={false}
              />
              {hasAnyCacheInDaily && (
                <Bar
                  name={t('usage.cacheRead')}
                  dataKey="cacheRead"
                  stackId="breakdown"
                  fill="var(--color-chart-3)"
                  maxBarSize={40}
                  isAnimationActive={false}
                />
              )}
              {hasAnyCacheInDaily && (
                <Bar
                  name={t('usage.cacheWrite')}
                  dataKey="cacheWrite"
                  stackId="breakdown"
                  fill="var(--color-chart-4)"
                  radius={[3, 3, 0, 0]}
                  maxBarSize={40}
                  isAnimationActive={false}
                />
              )}
            </BarChart>
          </ResponsiveContainer>
        )}
      </div>

      {/* 365-day activity heatmap */}
      <OverviewHeatmap isZh={isZh} hideViewDetails />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function StatCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string;
}) {
  return (
    <div className="rounded-lg border border-border/50 bg-card p-5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {sub && <p className="mt-0.5 text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Data transforms
// ---------------------------------------------------------------------------

function deriveTokenBreakdownData(
  daily: UsageStatsResponse["daily"],
  days: number,
): Array<{ date: string; input: number; output: number; cacheRead: number; cacheWrite: number }> {
  if (daily.length === 0) return [];

  const byDate = new Map<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>();
  for (const row of daily) {
    const prev = byDate.get(row.date) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    prev.input += row.uncached_input_tokens ?? row.input_tokens;
    prev.output += row.output_tokens;
    prev.cacheRead += row.cache_read_tokens ?? 0;
    prev.cacheWrite += row.cache_creation_tokens ?? 0;
    byDate.set(row.date, prev);
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const result: Array<{ date: string; input: number; output: number; cacheRead: number; cacheWrite: number }> = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    const key = getLocalDateString(d);
    const entry = byDate.get(key);
    result.push({
      date: shortDate(key),
      input: entry?.input ?? 0,
      output: entry?.output ?? 0,
      cacheRead: entry?.cacheRead ?? 0,
      cacheWrite: entry?.cacheWrite ?? 0,
    });
  }
  return result;
}

const MAX_DISTINCT_MODELS = COLOR_PALETTE.length - 1; // Top 4 + "Other" = 5 distinct palette slots

function deriveChartData(
  daily: UsageStatsResponse["daily"],
  days: number,
  formatOtherLabel: (otherCount: number) => string,
): {
  chartData: Array<Record<string, string | number>>;
  models: string[];
} {
  if (daily.length === 0) return { chartData: [], models: [] };

  const normalised = daily.map((row) => ({
    ...row,
    model: row.model || "unknown",
  }));

  // Rank models by total tokens across the window; collapse tail beyond Top 4 into "Other"
  // so every chart series has a unique color from the 5-token palette.
  const totalsByModel = new Map<string, number>();
  for (const row of normalised) {
    const total = (row.uncached_input_tokens ?? row.input_tokens)
      + row.output_tokens
      + (row.cache_read_tokens ?? 0)
      + (row.cache_creation_tokens ?? 0);
    totalsByModel.set(row.model, (totalsByModel.get(row.model) || 0) + total);
  }
  const rankedModels = Array.from(totalsByModel.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([m]) => m);

  const hasTail = rankedModels.length > COLOR_PALETTE.length;
  const topModels = hasTail ? rankedModels.slice(0, MAX_DISTINCT_MODELS) : rankedModels;
  const topSet = new Set(topModels);
  const otherLabel = hasTail ? formatOtherLabel(rankedModels.length - topModels.length) : null;
  const models = otherLabel ? [...topModels, otherLabel] : topModels;

  const byDate = new Map<string, Record<string, number>>();
  for (const row of normalised) {
    const total = (row.uncached_input_tokens ?? row.input_tokens)
      + row.output_tokens
      + (row.cache_read_tokens ?? 0)
      + (row.cache_creation_tokens ?? 0);
    if (!byDate.has(row.date)) {
      byDate.set(row.date, {});
    }
    const entry = byDate.get(row.date)!;
    const bucket = topSet.has(row.model) ? row.model : (otherLabel ?? row.model);
    entry[bucket] = (entry[bucket] || 0) + total;
  }

  const allDates: string[] = [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    allDates.push(getLocalDateString(d));
  }

  const chartData = allDates.map((date) => {
    const modelTokens = byDate.get(date) || {};
    const row: Record<string, string | number> = { date: shortDate(date) };
    for (const m of models) {
      row[m] = modelTokens[m] || 0;
    }
    return row;
  });

  return { chartData, models };
}
