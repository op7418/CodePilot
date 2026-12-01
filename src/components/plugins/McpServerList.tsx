'use client';

import { Button } from '@/components/ui/button';
import { SpinnerGap, WifiHigh } from "@/components/ui/icon";
import { CodePilotIcon } from "@/components/ui/semantic-icon";
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  ExtensionCardMenu,
  ExtensionRuntimeMatrixRow,
  formatCompactEstTokens,
  type RuntimeInjectionMatrixDto,
} from '@/components/plugins/ExtensionRuntimeRow';
import { useTranslation } from '@/hooks/useTranslation';
import { showToast } from '@/hooks/useToast';
import type { TranslationKey } from '@/i18n';
import type { MCPServer } from '@/types';
import { cn } from '@/lib/utils';
import { useState, useCallback } from 'react';

export interface McpRuntimeStatus {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  serverInfo?: { name: string; version: string };
  tools?: { name: string; description?: string }[];
}

export interface NativeMcpMetricsDto {
  status: 'connected' | 'connecting' | 'failed' | 'disabled';
  tools: number;
  toolNames: string[];
  lastConnectMs?: number;
  connectedAt?: number;
  estimatedTokens?: number;
  error?: string;
}

type MCPServerWithSource = MCPServer & { _source?: string };

interface McpServerListProps {
  servers: Record<string, MCPServerWithSource>;
  matrices?: Record<string, RuntimeInjectionMatrixDto>;
  nativeMetrics?: Record<string, NativeMcpMetricsDto>;
  recentCallsByServer?: Record<string, number>;
  recentTurnsSampled?: number;
  onOpenDetail: (name: string, server: MCPServerWithSource, initialMode?: 'detail' | 'edit') => void;
  onRequestDelete?: (name: string) => void;
  onToggleEnabled?: (name: string, enabled: boolean) => void;
  runtimeStatus?: McpRuntimeStatus[];
  activeSessionId?: string;
}

function getServerTypeInfo(server: MCPServer): { label: string; iconKind: 'wifi' | 'web' | 'disk'; color: string } {
  const type = server.type || 'stdio';
  switch (type) {
    case 'sse':
      return { label: 'SSE', iconKind: 'wifi', color: 'text-primary' };
    case 'http':
      return { label: 'HTTP', iconKind: 'web', color: 'text-status-success-foreground' };
    default:
      return { label: 'stdio', iconKind: 'disk', color: 'text-muted-foreground' };
  }
}

export function getLocalizedMcpStatusPill(
  status: McpRuntimeStatus['status'],
  t: (key: TranslationKey) => string,
) {
  switch (status) {
    case 'connected':
      return { label: t('mcp.status.connected' as TranslationKey), tone: 'bg-status-success-muted text-status-success-foreground', dot: 'bg-status-success-foreground' };
    case 'failed':
      return { label: t('mcp.status.failed' as TranslationKey), tone: 'bg-status-error-muted text-status-error-foreground', dot: 'bg-status-error-foreground' };
    case 'needs-auth':
      return { label: t('mcp.status.needsAuth' as TranslationKey), tone: 'bg-status-warning-muted text-status-warning-foreground', dot: 'bg-status-warning-foreground' };
    case 'pending':
      return { label: t('mcp.status.pending' as TranslationKey), tone: 'bg-primary/10 text-primary', dot: 'bg-primary' };
    case 'disabled':
      return { label: t('mcp.status.disabled' as TranslationKey), tone: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground' };
    default:
      return null;
  }
}

export function McpServerList({
  servers,
  matrices,
  nativeMetrics,
  recentCallsByServer,
  recentTurnsSampled = 20,
  onOpenDetail,
  onRequestDelete,
  onToggleEnabled,
  runtimeStatus,
  activeSessionId,
}: McpServerListProps) {
  const { t } = useTranslation();
  const entries = Object.entries(servers);
  const [reconnecting, setReconnecting] = useState<Set<string>>(new Set());
  const [toggling, setToggling] = useState<Set<string>>(new Set());

  const handleReconnect = useCallback(async (serverName: string) => {
    if (!activeSessionId) return;
    setReconnecting(prev => new Set(prev).add(serverName));
    try {
      const res = await fetch('/api/plugins/mcp/reconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSessionId, serverName }),
      });
      if (!res.ok) {
        let message = `${res.status} ${res.statusText}`;
        try {
          const data = await res.json();
          if (data?.error) message = data.error;
        } catch { /* ignore */ }
        showToast({
          type: 'error',
          message: `${t('mcp.reconnect' as TranslationKey)} · ${serverName}: ${message}`,
        });
      }
    } catch (err) {
      showToast({
        type: 'error',
        message: `${t('mcp.reconnect' as TranslationKey)} · ${serverName}: ${(err as Error).message}`,
      });
    } finally {
      setReconnecting(prev => {
        const next = new Set(prev);
        next.delete(serverName);
        return next;
      });
    }
  }, [activeSessionId, t]);

  const handleToggle = useCallback(async (serverName: string, enabled: boolean) => {
    if (!activeSessionId) return;
    setToggling(prev => new Set(prev).add(serverName));
    try {
      await fetch('/api/plugins/mcp/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSessionId, serverName, enabled }),
      });
    } catch {
      // Best effort
    } finally {
      setToggling(prev => {
        const next = new Set(prev);
        next.delete(serverName);
        return next;
      });
    }
  }, [activeSessionId]);

  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
        <CodePilotIcon name="disk" size={40} className="mb-3 opacity-50" aria-hidden />
        <p className="text-sm">{t('mcp.noServers')}</p>
        <p className="text-xs mt-1">{t('mcp.noServersDesc')}</p>
      </div>
    );
  }

  const statusByName = new Map<string, McpRuntimeStatus>();
  if (runtimeStatus) {
    for (const s of runtimeStatus) {
      statusByName.set(s.name, s);
    }
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      {entries.map(([name, server]) => {
        const typeInfo = getServerTypeInfo(server);
        const runtime = statusByName.get(name);
        const nativeMetric = nativeMetrics?.[name];
        const isReconnecting = reconnecting.has(name);
        const isToggling = toggling.has(name);
        const isDisabled = server.enabled === false;
        // When a server is disabled via the toggle, never show stale connected
        // status or latency metrics from an earlier session.
        const effectiveRuntime = isDisabled ? undefined : runtime;
        const effectiveNativeMetric = isDisabled ? undefined : nativeMetric;
        const statusPill = isDisabled
          ? getLocalizedMcpStatusPill('disabled', t)
          : effectiveRuntime
            ? getLocalizedMcpStatusPill(effectiveRuntime.status, t)
            : null;
        const isProjectReadOnly = server._source === 'project';
        const deleteDisabledReason = isProjectReadOnly
          ? t('mcp.readOnlyReason.project' as TranslationKey)
          : null;

        const toolCount =
          (effectiveNativeMetric && effectiveNativeMetric.tools > 0 ? effectiveNativeMetric.tools : undefined)
          ?? (effectiveRuntime?.tools && effectiveRuntime.tools.length > 0 ? effectiveRuntime.tools.length : undefined);

        // Only show token estimate when backed by real serialized schemas (Native)
        // or real tool descriptions — never fabricate with a fixed placeholder size.
        const estTokens =
          effectiveNativeMetric?.estimatedTokens
          ?? (effectiveRuntime?.tools && effectiveRuntime.tools.length > 0 && effectiveRuntime.tools.every((tl) => typeof tl.description === 'string' && tl.description.length > 0)
            ? Math.ceil(effectiveRuntime.tools.reduce((sum, tl) => sum + tl.name.length + (tl.description?.length ?? 0), 0) / 4)
            : undefined);

        const recentCalls = recentCallsByServer?.[name] ?? 0;

        const commandLine = server.url
          ? server.url
          : `${server.command} ${server.args?.join(' ') || ''}`;

        return (
          <div
            key={name}
            role="button"
            tabIndex={0}
            onClick={() => onOpenDetail(name, server, 'detail')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenDetail(name, server, 'detail');
              }
            }}
            aria-label={`${name} — ${typeInfo.label}`}
            className={cn(
              "rounded-lg bg-card border border-border/50 p-5 cursor-pointer transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring flex flex-col gap-2",
              isDisabled && "opacity-60 hover:bg-card",
            )}
          >
            {/* Row 1: Switch + name + transport/status pills + kebab menu */}
            <div className="flex items-center gap-2">
              {onToggleEnabled && (
                <Switch
                  size="sm"
                  checked={!isDisabled}
                  onCheckedChange={(checked) => onToggleEnabled(name, checked)}
                  onClick={(e) => e.stopPropagation()}
                />
              )}
              <span className="text-sm font-medium font-mono truncate min-w-0 flex-1">
                {name}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0">
                {typeInfo.iconKind === 'wifi' ? (
                  <WifiHigh size={10} className={typeInfo.color} />
                ) : typeInfo.iconKind === 'web' ? (
                  <CodePilotIcon name="web_simple" size={10} className={typeInfo.color} aria-hidden />
                ) : (
                  <CodePilotIcon name="disk" size={10} className={typeInfo.color} aria-hidden />
                )}
                {typeInfo.label}
              </span>
              {statusPill ? (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium shrink-0",
                    statusPill.tone,
                  )}
                >
                  <span className={cn("size-1.5 rounded-full", statusPill.dot)} />
                  {statusPill.label}
                </span>
              ) : !activeSessionId ? (
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0">
                  {t('mcp.status.noActiveSession' as TranslationKey)}
                </span>
              ) : null}
              <ExtensionCardMenu
                onDetail={() => onOpenDetail(name, server, 'detail')}
                onEdit={!isProjectReadOnly ? () => onOpenDetail(name, server, 'edit') : undefined}
                onDelete={!isProjectReadOnly && onRequestDelete ? () => onRequestDelete(name) : undefined}
                deleteDisabledReason={deleteDisabledReason}
              />
            </div>

            {/* Row 2: Command / URL */}
            <p
              className="text-xs font-mono text-muted-foreground leading-relaxed line-clamp-2 break-all"
              title={commandLine}
            >
              {commandLine}
            </p>

            {/* Row 3: 3-runtime injection dots */}
            <ExtensionRuntimeMatrixRow matrix={matrices?.[name]} className="mt-0.5" />

            {/* Row 4: Real / labeled-estimated impact metrics (only present fields) */}
            {(toolCount !== undefined || estTokens !== undefined || typeof effectiveNativeMetric?.lastConnectMs === 'number' || recentCalls > 0) && (
              <div className="flex items-center flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                {toolCount !== undefined && (
                  <span>{t('mcp.toolCount' as TranslationKey, { count: toolCount })}</span>
                )}
                {estTokens !== undefined && estTokens > 0 && (
                  <>
                    {toolCount !== undefined && <span aria-hidden>·</span>}
                    <span>
                      {t('plugins.metrics.estTokens' as TranslationKey, {
                        tokens: formatCompactEstTokens(estTokens),
                      })}
                    </span>
                  </>
                )}
                {typeof effectiveNativeMetric?.lastConnectMs === 'number' && (
                  <>
                    {(toolCount !== undefined || (estTokens !== undefined && estTokens > 0)) && <span aria-hidden>·</span>}
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="cursor-help underline decoration-dotted underline-offset-2" onClick={(e) => e.stopPropagation()}>
                          {t('plugins.metrics.connectMs' as TranslationKey, { ms: effectiveNativeMetric.lastConnectMs })}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="text-xs">
                        {t('plugins.metrics.connectMsTooltip' as TranslationKey)}
                      </TooltipContent>
                    </Tooltip>
                  </>
                )}
                {recentCalls > 0 && (
                  <>
                    {(toolCount !== undefined || (estTokens !== undefined && estTokens > 0) || typeof effectiveNativeMetric?.lastConnectMs === 'number') && <span aria-hidden>·</span>}
                    <span>
                      {t('plugins.metrics.recentCalls' as TranslationKey, {
                        turns: recentTurnsSampled,
                        count: recentCalls,
                      })}
                    </span>
                  </>
                )}
              </div>
            )}

            {/* Reconnect / Enable quick action when runtime reports failed/disabled */}
            {(runtime?.status === 'failed' || runtime?.status === 'disabled') && activeSessionId && (
              <div className="flex items-center gap-1 mt-1 self-end">
                {runtime?.status === 'failed' && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-muted-foreground hover:text-primary"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleReconnect(name);
                    }}
                    disabled={isReconnecting}
                    title={t('mcp.reconnect' as TranslationKey)}
                  >
                    {isReconnecting ? (
                      <SpinnerGap size={14} className="animate-spin" />
                    ) : (
                      <CodePilotIcon name="refresh" size="sm" aria-hidden />
                    )}
                  </Button>
                )}
                {runtime?.status === 'disabled' && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 text-muted-foreground hover:text-status-success-foreground"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleToggle(name, true);
                    }}
                    disabled={isToggling}
                    title={t('mcp.enable' as TranslationKey)}
                  >
                    {isToggling ? (
                      <SpinnerGap size={14} className="animate-spin" />
                    ) : (
                      <CodePilotIcon name="play" size="sm" aria-hidden />
                    )}
                  </Button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
