"use client";

import { useState, useEffect, useCallback, useImperativeHandle, forwardRef } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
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
import { Plus, SpinnerGap, Lock } from "@/components/ui/icon";
import { CodePilotIcon } from "@/components/ui/semantic-icon";
import {
  ExtensionCardMenu,
  ExtensionRuntimeMatrixRow,
  formatCompactEstTokens,
  matchesExtensionRuntimeFilter,
  type ExtensionRuntimeFilter,
} from "@/components/plugins/ExtensionRuntimeRow";
import { SkillDetailDialog } from "./SkillDetailDialog";
import { useTranslation } from "@/hooks/useTranslation";
import { showToast } from "@/hooks/useToast";
import type { TranslationKey } from "@/i18n";
import { cn } from "@/lib/utils";
import type { SkillItem, SkillSource } from "./SkillListItem";

interface SkillsManagerProps {
  cwd?: string;
  sessionId?: string;
  search?: string;
  runtimeFilter?: ExtensionRuntimeFilter;
  onCountsChange?: (counts: Record<SkillSource, number>) => void;
  onCreateSkill?: () => void;
}

export interface SkillsManagerHandle {
  refresh: () => Promise<void>;
}

function getSkillReadOnlyReasonKey(reason: SkillItem["readOnlyReason"]): TranslationKey | null {
  if (reason === "sdk") return "skills.readOnlyReason.sdk";
  if (reason === "plugin") return "skills.readOnlyReason.plugin";
  if (reason === "file_not_writable") return "skills.readOnlyReason.fileNotWritable";
  if (reason === "out_of_cwd") return "skills.readOnlyReason.outOfCwd";
  return null;
}

export const SkillsManager = forwardRef<SkillsManagerHandle, SkillsManagerProps>(function SkillsManager(
  { cwd, sessionId, search = "", runtimeFilter = "all", onCountsChange, onCreateSkill },
  ref,
) {
  const { t } = useTranslation();
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [recentTurnsSampled, setRecentTurnsSampled] = useState(20);
  const [openSkill, setOpenSkill] = useState<SkillItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SkillItem | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchSkills = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (cwd) params.set("cwd", cwd);
      if (sessionId) params.set("sessionId", sessionId);
      const qs = params.toString();
      const res = await fetch(`/api/skills${qs ? `?${qs}` : ""}`);
      if (res.ok) {
        const data = await res.json();
        setSkills(data.skills || []);
        if (typeof data.recentTurnsSampled === "number") {
          setRecentTurnsSampled(data.recentTurnsSampled);
        }
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [cwd, sessionId]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams();
    if (cwd) params.set("cwd", cwd);
    if (sessionId) params.set("sessionId", sessionId);
    const qs = params.toString();
    fetch(`/api/skills${qs ? `?${qs}` : ""}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        setSkills(data.skills || []);
        if (typeof data.recentTurnsSampled === "number") {
          setRecentTurnsSampled(data.recentTurnsSampled);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [cwd, sessionId]);

  useImperativeHandle(ref, () => ({ refresh: fetchSkills }), [fetchSkills]);

  const buildSkillUrl = useCallback(
    (skill: SkillItem) => {
      const params = new URLSearchParams();
      if (skill.source === "installed" && skill.installedSource) {
        params.set("source", skill.installedSource);
      }
      if (cwd) {
        params.set("cwd", cwd);
      }
      const qs = params.toString();
      return `/api/skills/${encodeURIComponent(skill.name)}${qs ? `?${qs}` : ""}`;
    },
    [cwd],
  );

  const handleDelete = useCallback(
    async (skill: SkillItem) => {
      const res = await fetch(buildSkillUrl(skill), { method: "DELETE" });
      if (res.ok) {
        setSkills((prev) =>
          prev.filter(
            (s) =>
              !(
                s.name === skill.name &&
                s.source === skill.source &&
                s.installedSource === skill.installedSource
              ),
          ),
        );
      } else {
        const body = await res.json().catch(() => ({}));
        showToast({
          type: "error",
          message: body?.error || `Failed to delete /${skill.name}`,
        });
      }
    },
    [buildSkillUrl],
  );

  const handleToggleEnabled = useCallback(
    async (skill: SkillItem, enabled: boolean) => {
      try {
        const res = await fetch("/api/skills/toggle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: skill.name, enabled }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        await fetchSkills();
      } catch (err) {
        showToast({
          type: "error",
          message: err instanceof Error ? err.message : `Failed to toggle /${skill.name}`,
        });
      }
    },
    [fetchSkills],
  );

  const filtered = skills.filter((s) => {
    if (!matchesExtensionRuntimeFilter(s.matrix, runtimeFilter)) return false;
    if (!search) return true;
    const q = search.toLowerCase();
    return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q);
  });

  const groups: Array<{
    source: SkillSource;
    labelKey: TranslationKey;
    items: SkillItem[];
  }> = [
    { source: "global", labelKey: "skills.source.global", items: filtered.filter((s) => s.source === "global") },
    { source: "project", labelKey: "skills.source.project", items: filtered.filter((s) => s.source === "project") },
    { source: "installed", labelKey: "skills.source.installed", items: filtered.filter((s) => s.source === "installed") },
    { source: "plugin", labelKey: "skills.source.plugin", items: filtered.filter((s) => s.source === "plugin") },
    { source: "sdk", labelKey: "skills.source.sdk", items: filtered.filter((s) => s.source === "sdk") },
  ];

  useEffect(() => {
    if (!onCountsChange || loading) return;
    onCountsChange({
      global: groups[0].items.length,
      project: groups[1].items.length,
      installed: groups[2].items.length,
      plugin: groups[3].items.length,
      sdk: groups[4].items.length,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered.length, runtimeFilter, search, loading]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <SpinnerGap size={20} className="animate-spin text-muted-foreground" />
        <span className="ml-2 text-sm text-muted-foreground">
          {t("skills.loadingSkills")}
        </span>
      </div>
    );
  }

  if (filtered.length === 0) {
    return (
      <SkillsEmptyState
        onCreate={onCreateSkill}
        hasSearch={!!search || runtimeFilter !== "all"}
      />
    );
  }

  return (
    <>
      <div className="space-y-8">
        {groups.map((group) =>
          group.items.length === 0 ? null : (
            <section key={group.source}>
              <header className="mb-3">
                <h4 className="text-sm font-medium">
                  {t(group.labelKey)}
                  <span className="text-xs text-muted-foreground ml-2">
                    ({group.items.length})
                  </span>
                </h4>
              </header>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {group.items.map((skill) => (
                  <SkillCard
                    key={skill.filePath || `${skill.source}:${skill.installedSource ?? "default"}:${skill.name}`}
                    skill={skill}
                    recentTurnsSampled={recentTurnsSampled}
                    onOpen={() => setOpenSkill(skill)}
                    onToggle={(enabled) => { void handleToggleEnabled(skill, enabled); }}
                    onRequestDelete={() => setDeleteTarget(skill)}
                  />
                ))}
              </div>
            </section>
          ),
        )}
      </div>

      <SkillDetailDialog
        skill={openSkill}
        onClose={() => setOpenSkill(null)}
        onDelete={handleDelete}
      />

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("plugins.menu.delete" as TranslationKey)} /{deleteTarget?.name}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.filePath || `/${deleteTarget?.name ?? ""}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => {
                if (deleteTarget) {
                  void handleDelete(deleteTarget);
                  setDeleteTarget(null);
                }
              }}
            >
              {t("plugins.menu.delete" as TranslationKey)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
});

function SkillCard({
  skill,
  recentTurnsSampled,
  onOpen,
  onToggle,
  onRequestDelete,
}: {
  skill: SkillItem;
  recentTurnsSampled: number;
  onOpen: () => void;
  onToggle: (enabled: boolean) => void;
  onRequestDelete: () => void;
}) {
  const { t } = useTranslation();
  const editable = skill.editable !== false;
  const readOnlyReasonKey = getSkillReadOnlyReasonKey(skill.readOnlyReason);
  const readOnlyReasonText = readOnlyReasonKey ? t(readOnlyReasonKey) : null;
  const isSwitchable =
    skill.source === "global" || skill.source === "project" || skill.source === "installed";
  const isEnabled = skill.enabled !== false;

  const impactParts: string[] = [];
  if (typeof skill.estimatedTokens === "number" && skill.estimatedTokens > 0) {
    impactParts.push(
      t("plugins.metrics.estTokens" as TranslationKey, {
        tokens: formatCompactEstTokens(skill.estimatedTokens),
      }),
    );
  }
  if (typeof skill.recentCalls === "number" && skill.recentCalls > 0) {
    impactParts.push(
      t("plugins.metrics.recentCalls" as TranslationKey, {
        turns: recentTurnsSampled,
        count: skill.recentCalls,
      }),
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onOpen();
        }
      }}
      aria-label={`/${skill.name} — ${skill.description}`}
      className={cn(
        "rounded-lg bg-card border border-border/50 p-5 cursor-pointer transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring flex flex-col gap-2",
        isSwitchable && !isEnabled && "opacity-60 hover:bg-card",
      )}
    >
      {/* Row 1: Switch + name + source/readonly pill + kebab menu */}
      <div className="flex items-center gap-2">
        <Switch
          size="sm"
          checked={isSwitchable ? isEnabled : true}
          disabled={!isSwitchable}
          onCheckedChange={onToggle}
          onClick={(e) => e.stopPropagation()}
          title={!isSwitchable ? (readOnlyReasonText ?? undefined) : undefined}
        />
        <span className="text-sm font-medium font-mono truncate min-w-0 flex-1">
          /{skill.name}
        </span>
        {!editable && readOnlyReasonText && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
            title={readOnlyReasonText}
          >
            <Lock size={10} />
            {skill.source}
          </span>
        )}
        <ExtensionCardMenu
          onDetail={onOpen}
          onDelete={editable ? onRequestDelete : undefined}
          deleteDisabledReason={!editable ? readOnlyReasonText : null}
        />
      </div>

      {/* Row 2: Description */}
      {skill.description && (
        <p className="text-xs text-muted-foreground leading-relaxed line-clamp-2">
          {skill.description}
        </p>
      )}

      {/* Row 3: 3-runtime injection dots */}
      <ExtensionRuntimeMatrixRow matrix={skill.matrix} className="mt-0.5" />

      {/* Row 4: Real / labeled-estimated impact metrics */}
      {impactParts.length > 0 && (
        <p className="text-[11px] text-muted-foreground tabular-nums">
          {impactParts.join(" · ")}
        </p>
      )}
    </div>
  );
}

function SkillsEmptyState({
  onCreate,
  hasSearch,
}: {
  onCreate?: () => void;
  hasSearch: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="rounded-lg border border-border/50 bg-card p-10 flex flex-col items-center text-center gap-3">
      <CodePilotIcon name="skill" size="xl" className="opacity-40 text-muted-foreground" />
      <div className="text-sm font-medium">{t("skills.noSkillsFound")}</div>
      {!hasSearch && onCreate && (
        <Button variant="default" size="sm" className="gap-1.5 mt-1" onClick={onCreate}>
          <Plus size={14} weight="bold" />
          {t("skills.newSkill")}
        </Button>
      )}
    </div>
  );
}
