"use client";

import { useState, useEffect, useCallback, forwardRef, useImperativeHandle, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { List, SpinnerGap } from "@/components/ui/icon";
import { CodePilotIcon } from "@/components/ui/semantic-icon";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  McpServerList,
  getLocalizedMcpStatusPill,
  type McpRuntimeStatus,
  type NativeMcpMetricsDto,
} from "@/components/plugins/McpServerList";
import {
  matchesExtensionRuntimeFilter,
  type ExtensionRuntimeFilter,
  type RuntimeInjectionMatrixDto,
} from "@/components/plugins/ExtensionRuntimeRow";
import { McpServerEditor } from "@/components/plugins/McpServerEditor";
import { McpServerDetailDialog } from "@/components/plugins/McpServerDetailDialog";
import { ConfigEditor } from "@/components/plugins/ConfigEditor";
import { BuiltInMcpSection } from "@/components/plugins/BuiltInMcpSection";
import { BUILTIN_MCP_CATALOG } from "@/lib/builtin-mcp-catalog";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";
import type { MCPServer } from "@/types";

type MCPServerWithSource = MCPServer & { _source?: string };

interface McpManagerProps {
  /**
   * `standalone` (default) renders the full page chrome — title /
   * description / add button / list+json tabs / runtime-status section.
   * Used by the legacy `/mcp` redirect surface (kept for one cycle).
   *
   * `embedded` strips the page-level chrome and renders only the
   * built-in catalog + installed-server grid + runtime status. The
   * unified `/plugins` ExtensionsPage owns the surrounding layout
   * (title, search, create dropdown, more-menu) and triggers add /
   * JSON editing through the imperative ref.
   */
  variant?: "standalone" | "embedded";
  /**
   * Reports the total visible server count to the host page so the
   * unified filter pill can display "MCP (N)". Sums built-in catalog
   * + user-installed servers — the count matches what the user sees
   * on the page (内置 + 已安装), which mirrors Skills/CLI counts that
   * include every visible row.
   */
  onCountChange?: (count: number) => void;
  /**
   * Free-text filter from the unified ExtensionsPage search box.
   * Filters both the built-in catalog (by name + i18n description)
   * and the user-installed server list (by name + command/url).
   * Empty string = show everything.
   */
  search?: string;
  runtimeFilter?: ExtensionRuntimeFilter;
}

export interface McpManagerHandle {
  /** Open the editor in add-server mode (used by ExtensionsPage's create dropdown). */
  addServer: () => void;
  /** Re-fetch the server list — called after McpJsonConfigDialog saves so the
   *  installed grid + count pill reflect external edits without a tab switch. */
  refresh: () => Promise<void>;
}

export const McpManager = forwardRef<McpManagerHandle, McpManagerProps>(function McpManager(
  { variant = "standalone", onCountChange, search = "", runtimeFilter = "all" },
  ref,
) {
  const { t } = useTranslation();
  const [servers, setServers] = useState<Record<string, MCPServerWithSource>>({});
  const [matrices, setMatrices] = useState<Record<string, RuntimeInjectionMatrixDto>>({});
  const [builtinMatrices, setBuiltinMatrices] = useState<Record<string, RuntimeInjectionMatrixDto>>({});
  const [nativeMetrics, setNativeMetrics] = useState<Record<string, NativeMcpMetricsDto>>({});
  const [recentCallsByServer, setRecentCallsByServer] = useState<Record<string, number>>({});
  const [recentTurnsSampled, setRecentTurnsSampled] = useState(20);
  const [loading, setLoading] = useState(true);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | undefined>();
  const [editingServer, setEditingServer] = useState<MCPServer | undefined>();
  const [tab, setTab] = useState<"list" | "json">("list");
  const [error, setError] = useState<string | null>(null);
  const [runtimeStatus, setRuntimeStatus] = useState<McpRuntimeStatus[]>([]);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);

  // Detail dialog (card click) — shared by user-installed cards (read + edit + delete).
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailName, setDetailName] = useState<string | null>(null);
  const [detailServer, setDetailServer] = useState<MCPServerWithSource | null>(null);
  const [detailInitialMode, setDetailInitialMode] = useState<"detail" | "edit">("detail");
  const [deleteTargetName, setDeleteTargetName] = useState<string | null>(null);
  const [jsonSaving, setJsonSaving] = useState(false);

  function handleOpenDetail(name: string, server: MCPServerWithSource, initialMode: "detail" | "edit" = "detail") {
    setDetailName(name);
    setDetailServer(server);
    setDetailInitialMode(initialMode);
    setDetailOpen(true);
  }

  const fetchServers = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch("/api/plugins/mcp");
      const data = await res.json();
      if (data.mcpServers) {
        setServers(data.mcpServers);
        if (data.matrices) setMatrices(data.matrices);
        if (data.builtinMatrices) setBuiltinMatrices(data.builtinMatrices);
        if (data.nativeMetrics) setNativeMetrics(data.nativeMetrics);
        if (data.recentCallsByServer) setRecentCallsByServer(data.recentCallsByServer);
        if (typeof data.recentTurnsSampled === "number") setRecentTurnsSampled(data.recentTurnsSampled);
      } else if (data.error) {
        setError(data.error);
      }
    } catch (err) {
      console.error("Failed to fetch MCP servers:", err);
      setError("Failed to connect to API");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchRuntimeStatus = useCallback(async () => {
    setRuntimeLoading(true);
    try {
      // Try to get active session from stream manager
      const sessionsRes = await fetch('/api/chat/sessions?status=active&limit=1');
      const sessionsData = await sessionsRes.json();
      const sessionId = sessionsData?.sessions?.[0]?.id;

      if (!sessionId) {
        setActiveSessionId(null);
        setRuntimeStatus([]);
        return;
      }

      setActiveSessionId(sessionId);
      const res = await fetch(`/api/plugins/mcp/status?sessionId=${encodeURIComponent(sessionId)}`);
      const data = await res.json();
      if (data.servers) {
        setRuntimeStatus(data.servers);
      }
    } catch {
      // Runtime status unavailable
    } finally {
      setRuntimeLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchServers();
    fetchRuntimeStatus();
  }, [fetchServers, fetchRuntimeStatus]);

  // Add-server flow: open the standalone editor Dialog. Edit flow no
  // longer routes through here — clicking a card opens the detail
  // dialog which has its own in-place edit view (see handleOpenDetail
  // above and McpServerDetailDialog).
  function handleAdd() {
    setEditingName(undefined);
    setEditingServer(undefined);
    setEditorOpen(true);
  }

  // Save handler used by BOTH the add Editor (toolbar entry) and the
  // detail-dialog edit view (card click). When the latter calls in,
  // `editingName` is undefined — we infer the rename path from the
  // current servers map instead.
  const persistSave = useCallback(async (originalName: string | undefined, name: string, server: MCPServer) => {
    if (originalName && originalName !== name) {
      // Rename: preserve _source from the original entry
      const original = servers[originalName];
      const updated: Record<string, MCPServerWithSource> = { ...servers };
      delete updated[originalName];
      updated[name] = original?._source ? { ...server, _source: original._source } : server;
      try {
        await fetch("/api/plugins/mcp", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mcpServers: updated }),
        });
        setServers(updated);
      } catch (err) {
        console.error("Failed to save MCP server:", err);
      }
      return;
    }
    if (originalName) {
      // Edit in-place: preserve _source
      const original = servers[originalName];
      const serverWithSource: MCPServerWithSource = original?._source ? { ...server, _source: original._source } : server;
      const updated = { ...servers, [name]: serverWithSource };
      try {
        await fetch("/api/plugins/mcp", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mcpServers: updated }),
        });
        setServers(updated);
      } catch (err) {
        console.error("Failed to save MCP server:", err);
      }
      return;
    }
    // Add new
    try {
      const res = await fetch("/api/plugins/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, server }),
      });
      if (res.ok) {
        setServers((prev) => ({ ...prev, [name]: server }));
      } else {
        const data = await res.json();
        console.error("Failed to add MCP server:", data.error);
      }
    } catch (err) {
      console.error("Failed to add MCP server:", err);
    }
  }, [servers]);

  const handlePersistentToggle = useCallback(async (name: string, enabled: boolean) => {
    const updated = { ...servers };
    updated[name] = { ...updated[name], enabled };
    setServers(updated);
    try {
      const res = await fetch('/api/plugins/mcp', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcpServers: updated }),
      });
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}`);
      }
      await fetchServers();
    } catch (err) {
      console.error('Failed to toggle MCP server:', err);
      // Revert on failure
      fetchServers();
    }
  }, [servers, fetchServers]);

  async function handleDelete(name: string) {
    try {
      const res = await fetch(`/api/plugins/mcp/${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setServers((prev) => {
          const updated = { ...prev };
          delete updated[name];
          return updated;
        });
      } else {
        const data = await res.json();
        console.error("Failed to delete MCP server:", data.error);
      }
    } catch (err) {
      console.error("Failed to delete MCP server:", err);
    }
  }

  // Editor Dialog (toolbar add) save handler — bridges to persistSave
  // with `editingName` as the "original" key so rename works the same
  // way it always did. Add-mode passes editingName=undefined.
  async function handleAddEditorSave(name: string, server: MCPServer) {
    await persistSave(editingName, name, server);
  }

  async function handleJsonSave(jsonStr: string) {
    setJsonSaving(true);
    try {
      const parsed = JSON.parse(jsonStr) as Record<string, MCPServer>;
      // JSON editor only manages settings.json servers.
      // Merge back: keep claude.json servers untouched, replace settings.json servers.
      const claudeJsonServers: Record<string, MCPServerWithSource> = {};
      for (const [name, server] of Object.entries(servers)) {
        if (server._source === 'claude.json') {
          claudeJsonServers[name] = server;
        }
      }
      const settingsServers: Record<string, MCPServerWithSource> = {};
      for (const [name, server] of Object.entries(parsed)) {
        settingsServers[name] = { ...server, _source: 'settings.json' };
      }
      const merged = { ...claudeJsonServers, ...settingsServers };
      await fetch("/api/plugins/mcp", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mcpServers: merged }),
      });
      setServers(merged);
    } catch (err) {
      console.error("Failed to save MCP config:", err);
    } finally {
      setJsonSaving(false);
    }
  }

  const serverCount = Object.keys(servers).length;

  // Imperative API for ExtensionsPage's create dropdown + JSON dialog
  // post-save refresh. Exposed via forwardRef so the parent can trigger
  // add-server / re-fetch the server list without us rendering our own
  // page chrome.
  useImperativeHandle(
    ref,
    () => ({
      addServer: () => handleAdd(),
      refresh: fetchServers,
    }),
    [fetchServers],
  );

  const isEmbedded = variant === "embedded";

  // Filter user-installed servers by search (name + command/url) so the
  // ExtensionsPage search box scopes to the MCP tab data. Built-in
  // catalog filtering happens inside <BuiltInMcpSection> via its own
  // search prop. Runtime status is intentionally not filtered — it's
  // a debugging surface, not part of the "browse" list.
  const query = search.trim().toLowerCase();
  const filteredServers = useMemo(() => {
    const out: Record<string, MCPServerWithSource> = {};
    for (const [name, server] of Object.entries(servers)) {
      if (runtimeFilter !== "all" && !matchesExtensionRuntimeFilter(matrices[name], runtimeFilter)) {
        continue;
      }
      if (!query) {
        out[name] = server;
        continue;
      }
      if (name.toLowerCase().includes(query)) {
        out[name] = server;
        continue;
      }
      const command = (server as { command?: string }).command;
      const url = (server as { url?: string }).url;
      if ((command && command.toLowerCase().includes(query)) ||
          (url && url.toLowerCase().includes(query))) {
        out[name] = server;
      }
    }
    return out;
  }, [servers, matrices, runtimeFilter, query]);
  const filteredServerCount = Object.keys(filteredServers).length;

  const visibleBuiltinCount = useMemo(() => {
    return BUILTIN_MCP_CATALOG.filter((entry) => {
      if (runtimeFilter !== "all" && !matchesExtensionRuntimeFilter(builtinMatrices[entry.name], runtimeFilter)) {
        return false;
      }
      if (!query) return true;
      const description = t(entry.descriptionKey as TranslationKey).toLowerCase();
      return entry.name.toLowerCase().includes(query) || description.includes(query);
    }).length;
  }, [builtinMatrices, runtimeFilter, query, t]);

  useEffect(() => {
    if (loading) return;
    onCountChange?.(visibleBuiltinCount + filteredServerCount);
  }, [visibleBuiltinCount, filteredServerCount, loading, onCountChange]);

  // Body shared by both variants — built-in catalog + installed list +
  // runtime status. Kept in a named const so the standalone branch can
  // wrap it in the legacy List/JSON Tabs without duplication.
  const bodyContent = useMemo(
    () => (
      <>
        {error && (
          <div className="rounded-md bg-destructive/10 p-3 mb-4">
            <p className="text-sm text-destructive">{error}</p>
          </div>
        )}

        <BuiltInMcpSection
          search={search}
          runtimeFilter={runtimeFilter}
          builtinMatrices={builtinMatrices}
        />

        {(query || runtimeFilter !== "all") && !loading && filteredServerCount === 0 && visibleBuiltinCount === 0 && (
          <p className="text-sm text-muted-foreground py-8 text-center">
            {t('plugins.search.noResults' as TranslationKey)}
          </p>
        )}

        {(filteredServerCount > 0 || (!query && runtimeFilter === "all" && !loading)) && (
          <>
            <header className="mb-3">
              <div className="flex items-center gap-2">
                <CodePilotIcon name="disk" size="sm" className="text-muted-foreground" aria-hidden />
                <h4 className="text-sm font-medium">
                  {t('mcp.installed.sectionTitle' as TranslationKey)}
                </h4>
                <span className="text-xs text-muted-foreground">
                  ({filteredServerCount}
                  {(query || runtimeFilter !== "all") && filteredServerCount !== serverCount ? ` / ${serverCount}` : ""}
                  )
                </span>
              </div>
              <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                {t('mcp.installed.sectionDescription' as TranslationKey)}
              </p>
            </header>

            {loading ? (
              <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
                <SpinnerGap size={16} className="animate-spin" />
                <p className="text-sm">{t('mcp.loadingServers')}</p>
              </div>
            ) : (
              <McpServerList
                servers={filteredServers}
                matrices={matrices}
                nativeMetrics={nativeMetrics}
                recentCallsByServer={recentCallsByServer}
                recentTurnsSampled={recentTurnsSampled}
                onOpenDetail={handleOpenDetail}
                onRequestDelete={(name) => setDeleteTargetName(name)}
                onToggleEnabled={handlePersistentToggle}
                runtimeStatus={runtimeStatus}
                activeSessionId={activeSessionId || undefined}
              />
            )}
          </>
        )}

        {/* Runtime status: live SDK runtime view of external servers. */}
        <div className="mt-8">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <CodePilotIcon name="mcp" size="md" className="text-muted-foreground" aria-hidden />
              <h4 className="text-sm font-medium">{t('mcp.runtimeStatus' as TranslationKey)}</h4>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 text-xs"
              onClick={fetchRuntimeStatus}
              disabled={runtimeLoading}
            >
              {runtimeLoading ? <SpinnerGap size={12} className="animate-spin" /> : <CodePilotIcon name="refresh" size={12} aria-hidden />}
              {t('mcp.refresh' as TranslationKey)}
            </Button>
          </div>

          {!activeSessionId ? (
            <p className="text-xs text-muted-foreground py-4 text-center">
              {t('mcp.status.noActiveSession' as TranslationKey)}
            </p>
          ) : runtimeStatus.length === 0 ? (
            <p className="text-xs text-muted-foreground py-4 text-center">
              {t('mcp.noRuntimeStatus' as TranslationKey)}
            </p>
          ) : (
            <div className="space-y-1.5">
              {runtimeStatus.map((s) => {
                const pill = getLocalizedMcpStatusPill(s.status, t);
                return (
                  <div key={s.name} className="flex items-center justify-between py-1.5 px-2 rounded-md bg-muted/30">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`h-2 w-2 rounded-full shrink-0 ${
                        s.status === 'connected' ? 'bg-status-success' :
                        s.status === 'failed' ? 'bg-status-error' :
                        s.status === 'pending' ? 'bg-primary' :
                        s.status === 'disabled' ? 'bg-muted-foreground' :
                        'bg-status-warning'
                      }`} />
                      <span className="text-xs font-medium truncate">{s.name}</span>
                    </div>
                    <Badge variant="outline" className="text-[10px] shrink-0">
                      {pill ? pill.label : s.status}
                    </Badge>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [error, filteredServers, loading, runtimeStatus, activeSessionId, runtimeLoading, serverCount, filteredServerCount, visibleBuiltinCount, search, query, runtimeFilter, matrices, builtinMatrices, nativeMetrics, recentCallsByServer, recentTurnsSampled],
  );

  const deleteConfirmTitle = deleteTargetName
    ? t("mcp.detail.deleteConfirm.title" as TranslationKey).replace("{name}", deleteTargetName)
    : "";
  const deleteConfirmDesc = deleteTargetName
    ? t("mcp.detail.deleteConfirm.description" as TranslationKey).replace(/\{name\}/g, deleteTargetName)
    : "";

  const cardDeleteDialog = (
    <AlertDialog open={!!deleteTargetName} onOpenChange={(open) => { if (!open) setDeleteTargetName(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{deleteConfirmTitle}</AlertDialogTitle>
          <AlertDialogDescription>{deleteConfirmDesc}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-white hover:bg-destructive/90"
            onClick={() => {
              if (deleteTargetName) {
                void handleDelete(deleteTargetName);
                setDeleteTargetName(null);
              }
            }}
          >
            {t("common.delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  if (isEmbedded) {
    return (
      <>
        {bodyContent}
        <McpServerEditor
          open={editorOpen}
          onOpenChange={setEditorOpen}
          name={editingName}
          server={editingServer}
          onSave={handleAddEditorSave}
        />
        <McpServerDetailDialog
          open={detailOpen}
          onOpenChange={setDetailOpen}
          name={detailName}
          server={detailServer}
          initialMode={detailInitialMode}
          runtime={detailName ? runtimeStatus.find((s) => s.name === detailName) ?? null : null}
          nativeMetric={detailName ? nativeMetrics[detailName] ?? null : null}
          onSave={(name, server) => persistSave(name, name, server)}
          onDelete={handleDelete}
        />
        {cardDeleteDialog}
      </>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Fixed header */}
      <div className="shrink-0 px-6 pt-4 pb-4">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold">
              {t('extensions.mcpServers')}
              {serverCount > 0 && (
                <span className="text-sm font-normal text-muted-foreground ml-2">
                  ({serverCount})
                </span>
              )}
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              {t('mcp.managerDesc' as TranslationKey)}
            </p>
          </div>
          <Button size="sm" className="gap-1" onClick={handleAdd}>
            <CodePilotIcon name="plus" size="sm" aria-hidden />
            {t('mcp.addServer')}
          </Button>
        </div>
      </div>

      {/* Scrollable content */}
      <div className="flex-1 overflow-y-auto p-6">

      <Tabs value={tab} onValueChange={(v) => setTab(v as "list" | "json")}>
        <TabsList>
          <TabsTrigger value="list" className="gap-1.5">
            <List size={14} />
            {t('mcp.listTab')}
          </TabsTrigger>
          <TabsTrigger value="json" className="gap-1.5">
            <CodePilotIcon name="code" size="sm" aria-hidden />
            {t('mcp.jsonTab')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="list" className="mt-4">
          {/* Built-in MCP capabilities — read-only catalog, sits above
              user-configurable external servers (Phase 2D.2). */}
          <BuiltInMcpSection />

          {/* User-installed servers — same Settings card chrome and
              two-col grid as the built-in section above, with a header
              that mirrors the same name + count layout. */}
          <header className="mb-3">
            <div className="flex items-center gap-2">
              <CodePilotIcon name="disk" size="sm" className="text-muted-foreground" aria-hidden />
              <h4 className="text-sm font-medium">
                {t('mcp.installed.sectionTitle' as TranslationKey)}
              </h4>
              <span className="text-xs text-muted-foreground">
                ({serverCount})
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
              {t('mcp.installed.sectionDescription' as TranslationKey)}
            </p>
          </header>

          {loading ? (
            <div className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
              <SpinnerGap size={16} className="animate-spin" />
              <p className="text-sm">{t('mcp.loadingServers')}</p>
            </div>
          ) : (
            <McpServerList
              servers={servers}
              onOpenDetail={handleOpenDetail}
              onToggleEnabled={handlePersistentToggle}
              runtimeStatus={runtimeStatus}
              activeSessionId={activeSessionId || undefined}
            />
          )}
        </TabsContent>

        <TabsContent value="json" className="mt-4">
          {Object.values(servers).some(s => s._source === 'claude.json') && (
            <p className="text-xs text-muted-foreground mb-2">
              Servers from ~/.claude.json are managed by Claude CLI and not shown here.
              Use the list tab to edit or delete them.
            </p>
          )}
          <ConfigEditor
            value={JSON.stringify(
              Object.fromEntries(
                Object.entries(servers)
                  .filter(([, v]) => v._source !== 'claude.json')
                  .map(([k, v]) => {
                    const { _source: _unused, ...rest } = v; // eslint-disable-line @typescript-eslint/no-unused-vars
                    return [k, rest];
                  })
              ),
              null,
              2,
            )}
            onSave={handleJsonSave}
            saving={jsonSaving}
            label={t('mcp.serverConfig')}
          />
        </TabsContent>
      </Tabs>

      {/* Runtime Status Section */}
      <div className="mt-8">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <CodePilotIcon name="mcp" size="md" className="text-muted-foreground" aria-hidden />
            <h4 className="text-sm font-medium">{t('mcp.runtimeStatus' as TranslationKey)}</h4>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1 text-xs"
            onClick={fetchRuntimeStatus}
            disabled={runtimeLoading}
          >
            {runtimeLoading ? <SpinnerGap size={12} className="animate-spin" /> : <CodePilotIcon name="refresh" size={12} aria-hidden />}
            {t('mcp.refresh' as TranslationKey)}
          </Button>
        </div>

        {!activeSessionId ? (
          <p className="text-xs text-muted-foreground py-4 text-center">
            {t('mcp.noActiveSession' as TranslationKey)}
          </p>
        ) : runtimeStatus.length === 0 ? (
          <p className="text-xs text-muted-foreground py-4 text-center">
            {t('mcp.noRuntimeStatus' as TranslationKey)}
          </p>
        ) : (
          <div className="space-y-1.5">
            {runtimeStatus.map((s) => (
              <div key={s.name} className="flex items-center justify-between py-1.5 px-2 rounded-md bg-muted/30">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`h-2 w-2 rounded-full shrink-0 ${
                    s.status === 'connected' ? 'bg-status-success' :
                    s.status === 'failed' ? 'bg-status-error' :
                    s.status === 'pending' ? 'bg-primary' :
                    s.status === 'disabled' ? 'bg-gray-400' :
                    'bg-status-warning'
                  }`} />
                  <span className="text-xs font-medium truncate">{s.name}</span>
                </div>
                <Badge variant="outline" className="text-[10px] shrink-0">
                  {s.status}
                </Badge>
              </div>
            ))}
          </div>
        )}
      </div>

      <McpServerEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        name={editingName}
        server={editingServer}
        onSave={handleAddEditorSave}
      />
      <McpServerDetailDialog
        open={detailOpen}
        onOpenChange={setDetailOpen}
        name={detailName}
        server={detailServer}
        runtime={detailName ? runtimeStatus.find((s) => s.name === detailName) ?? null : null}
        onSave={(name, server) => persistSave(name, name, server)}
        onDelete={handleDelete}
      />
      </div>
    </div>
  );
});
