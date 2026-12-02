"use client";

/**
 * Antigravity Gemini quota widget (D5).
 *
 * Renders the on-demand `agy -p "/usage" --output-format json` Gemini group
 * snapshot inside Settings → Providers ("Harness Accounts").
 *
 * Guardrails:
 * - Zero background polling (no `setInterval`). Refreshes ONLY when Settings
 *   mounts or the user clicks Refresh.
 * - Never renders when `snapshot` is null or has zero Gemini buckets.
 * - Omits reset time when `bucket.resetTime` is undefined (e.g. upstream
 *   reported `1970-01-01T00:00:00Z`).
 */

import type { AntigravityUsageBucket, AntigravityUsageSnapshot } from "@/lib/antigravity/usage";
import { cn } from "@/lib/utils";
import { ArrowClockwise } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";

type TranslateFn = (key: TranslationKey, params?: Record<string, string | number>) => string;

function formatBucketLabel(bucket: AntigravityUsageBucket, t: TranslateFn): string {
  if (bucket.window === "5h" || bucket.id === "gemini-5h") {
    return t("provider.antigravityQuota.window5h" as TranslationKey);
  }
  if (bucket.window === "weekly" || bucket.id === "gemini-weekly") {
    return t("provider.antigravityQuota.windowWeekly" as TranslationKey);
  }
  return bucket.name;
}

function formatResetTime(iso: string | undefined, t: TranslateFn): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return t("provider.codexQuota.rolledOver");
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return t("provider.codexQuota.resetsInMin", { n: mins });
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return t("provider.codexQuota.resetsInHour", { n: hrs });
  const days = Math.round(hrs / 24);
  return t("provider.codexQuota.resetsInDay", { n: days });
}

function remainingTone(remainingPercent: number): { bar: string; pct: string } {
  if (remainingPercent <= 15) {
    return {
      bar: "bg-status-error-foreground",
      pct: "text-status-error-foreground",
    };
  }
  if (remainingPercent <= 40) {
    return {
      bar: "bg-status-warning-foreground",
      pct: "text-status-warning-foreground",
    };
  }
  return {
    bar: "bg-status-success-foreground",
    pct: "text-status-success-foreground",
  };
}

function formatFetchedSource(fetchedAt: number | null | undefined, t: TranslateFn): string {
  if (!fetchedAt) return t("provider.antigravityQuota.sourceJustNow" as TranslationKey);
  const ageMs = Date.now() - fetchedAt;
  if (ageMs < 60_000) return t("provider.antigravityQuota.sourceJustNow" as TranslationKey);
  const time = new Date(fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return t("provider.antigravityQuota.sourceAt" as TranslationKey, { time });
}

export interface AntigravityQuotaWidgetProps {
  snapshot: AntigravityUsageSnapshot;
  fetchedAt?: number | null;
  onRefresh?: () => void;
  refreshing?: boolean;
}

export function AntigravityQuotaWidget({
  snapshot,
  fetchedAt,
  onRefresh,
  refreshing,
}: AntigravityQuotaWidgetProps) {
  const { t } = useTranslation();
  if (!snapshot.buckets || snapshot.buckets.length === 0) return null;

  return (
    <div
      className="rounded-md bg-muted/30 px-3.5 py-3 flex flex-col gap-3 mt-2"
      data-testid="antigravity-quota-widget"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] text-muted-foreground uppercase tracking-wider font-medium">
            {t("provider.antigravityQuota.title" as TranslationKey)}
          </div>
          <div className="text-[10px] text-muted-foreground mt-0.5">
            {formatFetchedSource(fetchedAt, t)}
          </div>
        </div>
        {onRefresh && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground gap-1 shrink-0"
            onClick={(e) => {
              e.stopPropagation();
              onRefresh();
            }}
            disabled={refreshing}
          >
            <ArrowClockwise size={12} className={cn(refreshing && "animate-spin")} />
            {t("provider.codexQuota.refresh")}
          </Button>
        )}
      </div>
      {snapshot.buckets.map((bucket) => {
        const pct = Math.max(0, Math.min(100, bucket.remainingPercent));
        const barTone = remainingTone(pct);
        const resetLabel = formatResetTime(bucket.resetTime, t);
        return (
          <div key={bucket.id} className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-muted-foreground">{formatBucketLabel(bucket, t)}</span>
              <span className={cn("font-mono font-medium", barTone.pct)}>
                {t("provider.antigravityQuota.remainingPercent" as TranslationKey, { pct: pct.toFixed(0) })}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-muted overflow-hidden">
              <div className={cn("h-full transition-all", barTone.bar)} style={{ width: `${pct}%` }} />
            </div>
            {resetLabel && (
              <div className="text-[10px] text-muted-foreground">{resetLabel}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}
