"use client";

import { DotsThree } from "@/components/ui/icon";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
import type { RuntimeId } from "@/lib/runtime/runtime-id";
import { BUILTIN_RUNTIME_REGISTRATIONS } from "@/lib/runtime/runtime-catalog";

export type ExtensionRuntimeFilter = "all" | RuntimeId;

export type InjectionState = "injected" | "not_injected" | "unknown";

export interface RuntimeInjectionCellDto {
  runtime: RuntimeId;
  state: InjectionState;
  reasonZh: string;
  reasonEn: string;
  switchUnsupported?: boolean;
}

export type RuntimeInjectionMatrixDto = Record<RuntimeId, RuntimeInjectionCellDto>;

const RUNTIME_ORDER: readonly { id: RuntimeId; label: string }[] =
  BUILTIN_RUNTIME_REGISTRATIONS.map((reg) => ({
    id: reg.id,
    label: reg.displayName.en,
  }));

export function matchesExtensionRuntimeFilter(
  matrix: RuntimeInjectionMatrixDto | undefined,
  filter: ExtensionRuntimeFilter,
): boolean {
  if (filter === "all") return true;
  if (!matrix) return false;
  return matrix[filter]?.state === "injected";
}

export function formatCompactEstTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

/**
 * Row 3 of every extension card across Skills / MCP / CLI:
 *   Claude Code ●   CodePilot ●   Codex ○
 * Hovering each item displays its loader-derived reason.
 */
export function ExtensionRuntimeMatrixRow({
  matrix,
  className,
}: {
  matrix?: RuntimeInjectionMatrixDto;
  className?: string;
}) {
  const { locale } = useTranslation();
  const isZh = locale === "zh";
  if (!matrix) return null;

  return (
    <div
      className={cn("flex items-center flex-wrap gap-x-3.5 gap-y-1 text-[11px]", className)}
      onClick={(e) => e.stopPropagation()}
    >
      {RUNTIME_ORDER.map(({ id, label }) => {
        const cell = matrix[id];
        if (!cell) return null;
        const reason = isZh ? cell.reasonZh : cell.reasonEn;
        return (
          <Tooltip key={id}>
            <TooltipTrigger asChild>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 cursor-help select-none",
                  cell.state === "injected"
                    ? cell.switchUnsupported
                      ? "text-status-warning-foreground"
                      : "text-foreground/85"
                    : "text-muted-foreground/75",
                )}
              >
                <span>{label}</span>
                {cell.state === "injected" ? (
                  <span
                    aria-label="injected"
                    className={cn(
                      "inline-block size-2 rounded-full",
                      cell.switchUnsupported ? "bg-status-warning-foreground" : "bg-status-success-foreground",
                    )}
                  />
                ) : cell.state === "not_injected" ? (
                  <span
                    aria-label="not injected"
                    className="inline-block size-2 rounded-full border border-muted-foreground/60"
                  />
                ) : (
                  <span
                    aria-label="unknown"
                    className="inline-flex items-center justify-center size-3.5 rounded-full border border-muted-foreground/50 text-[9px] leading-none font-medium"
                  >
                    ?
                  </span>
                )}
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" className="max-w-xs text-xs">
              {reason}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * Unified `⋯` kebab action menu for extension cards (Details / Edit / Delete).
 * Non-deletable / read-only items stay visible as disabled with their reason,
 * never hidden.
 */
export function ExtensionCardMenu({
  onDetail,
  onEdit,
  onDelete,
  deleteLabel,
  deleteDisabledReason,
}: {
  onDetail: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  deleteLabel?: string;
  deleteDisabledReason?: string | null;
}) {
  const { t } = useTranslation();
  const canDelete = !!onDelete && !deleteDisabledReason;
  const resolvedDeleteLabel = deleteLabel ?? t("plugins.menu.delete" as TranslationKey);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          aria-label={t("plugins.menu.moreActions" as TranslationKey)}
          title={t("plugins.menu.moreActions" as TranslationKey)}
          className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <DotsThree size={16} weight="bold" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-[180px]"
        onClick={(e) => e.stopPropagation()}
      >
        <DropdownMenuItem
          onSelect={() => {
            onDetail();
          }}
        >
          {t("plugins.menu.details" as TranslationKey)}
        </DropdownMenuItem>
        {onEdit && (
          <DropdownMenuItem
            onSelect={() => {
              onEdit();
            }}
          >
            {t("plugins.menu.edit" as TranslationKey)}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {canDelete ? (
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => {
              onDelete();
            }}
          >
            {resolvedDeleteLabel}
          </DropdownMenuItem>
        ) : (
          <div className="px-2 py-1.5 text-xs text-muted-foreground/70 select-none">
            <div className="opacity-60">{resolvedDeleteLabel}</div>
            {deleteDisabledReason && (
              <div className="text-[10px] leading-snug mt-0.5 text-muted-foreground">
                {deleteDisabledReason}
              </div>
            )}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
