"use client";

import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SpinnerGap, CheckCircle } from "@/components/ui/icon";
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";
import { NATIVE_NOTIFICATION_ERROR } from "@/lib/notification-error-codes";
import type { AssistantRuntimeInfo } from "./workspace-types";

// ── Onboarding Status Card ──

interface OnboardingCardProps {
  onboardingComplete: boolean;
  creatingSession: boolean;
  onStartOnboarding: () => void;
}

export function OnboardingCard({ onboardingComplete, creatingSession, onStartOnboarding }: OnboardingCardProps) {
  const { t } = useTranslation();

  // When complete: compact one-line status
  if (onboardingComplete) {
    return (
      <div className="rounded-lg border border-border/50 px-4 py-2.5 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <CheckCircle size={14} className="text-status-success-foreground" />
          <span className="text-xs text-status-success-foreground">{t('assistant.configured')}</span>
        </div>
        <Button
          variant="ghost"
          size="sm"
          className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2 h-auto p-0"
          onClick={onStartOnboarding}
          disabled={creatingSession}
        >
          {creatingSession ? (
            <SpinnerGap size={12} className="animate-spin" />
          ) : (
            t('assistant.reconfigure')
          )}
        </Button>
      </div>
    );
  }

  // When not complete: full card with Wizard button
  return (
    <div className="rounded-lg bg-card border border-border/50 p-5">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-medium">{t('assistant.onboardingTitle')}</h2>
          <p className="text-xs text-muted-foreground mt-1">{t('assistant.onboardingDesc')}</p>
          <p className="text-xs mt-1">
            <span className="text-status-warning-foreground">{t('assistant.onboardingNotStarted')}</span>
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={onStartOnboarding}
          disabled={creatingSession}
        >
          {creatingSession ? (
            <SpinnerGap size={14} className="animate-spin" />
          ) : (
            t('assistant.startOnboarding')
          )}
        </Button>
      </div>
    </div>
  );
}

// ── Assistant Runtime Card ──

interface CodePilotModelGroup {
  provider_id: string;
  provider_name: string;
  models: Array<{ value: string; label: string }>;
}

interface AssistantRuntimeCardProps {
  assistantRuntime?: AssistantRuntimeInfo;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  savingRoute?: boolean;
  onSelectRoute: (providerId: string, modelId: string) => Promise<void>;
  onConfigureProviders: () => void;
}

export function AssistantRuntimeCard({
  assistantRuntime,
  pickerOpen,
  onPickerOpenChange,
  savingRoute,
  onSelectRoute,
  onConfigureProviders,
}: AssistantRuntimeCardProps) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<CodePilotModelGroup[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  useEffect(() => {
    if (!pickerOpen) return;
    let cancelled = false;
    void (async () => {
      setLoadingModels(true);
      try {
        const res = await fetch("/api/providers/models?runtime=codepilot_runtime");
        const data = res.ok ? await res.json() : null;
        if (cancelled) return;
        const list = Array.isArray(data?.groups) ? (data.groups as CodePilotModelGroup[]) : [];
        // Belt-and-suspenders: never list harness-only accounts here.
        setGroups(
          list.filter(
            (g) => g.provider_id !== "env" && g.provider_id !== "codex_account" && g.models.length > 0,
          ),
        );
      } catch {
        if (!cancelled) setGroups([]);
      } finally {
        if (!cancelled) setLoadingModels(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pickerOpen]);

  const hasRoute = !!assistantRuntime?.providerId && !!assistantRuntime?.modelId;
  const routeSummary = hasRoute
    ? `${assistantRuntime.providerName || assistantRuntime.providerId} · ${assistantRuntime.modelDisplayName || assistantRuntime.modelId}`
    : t('assistant.runtimeNotConfigured' as TranslationKey);

  return (
    <div className="rounded-lg bg-card border border-border/50 p-5 space-y-3">
      <h2 className="text-base font-medium">{t('assistant.runtimeTitle' as TranslationKey)}</h2>
      <div className="space-y-2.5">
        <div className="flex flex-col gap-1 sm:flex-row sm:items-baseline sm:gap-4">
          <span className="text-xs text-muted-foreground sm:w-24 shrink-0">
            {t('assistant.runtimeLabel' as TranslationKey)}
          </span>
          <div className="min-w-0 space-y-1">
            <span className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-foreground">
              {t('assistant.runtimeFixedValue' as TranslationKey)}
            </span>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              {t('assistant.runtimeFixedHint' as TranslationKey)}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-4">
          <span className="text-xs text-muted-foreground sm:w-24 shrink-0">
            {t('assistant.providerModelLabel' as TranslationKey)}
          </span>
          <div className="flex flex-1 min-w-0 items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <span
                className={
                  hasRoute
                    ? "block text-xs font-medium text-foreground truncate"
                    : "block text-xs text-status-warning-foreground"
                }
              >
                {routeSummary}
              </span>
              {hasRoute && assistantRuntime?.source === 'resolved' && (
                <p className="text-[11px] text-muted-foreground">
                  {t('assistant.runtimeAutoModelHint' as TranslationKey)}
                </p>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs shrink-0"
              onClick={() => onPickerOpenChange(true)}
              disabled={savingRoute}
            >
              {savingRoute ? <SpinnerGap size={12} className="animate-spin" /> : null}
              {t('assistant.runtimeChangeModel' as TranslationKey)}
            </Button>
          </div>
        </div>
      </div>

      <Dialog open={pickerOpen} onOpenChange={onPickerOpenChange}>
        <DialogContent className="sm:max-w-lg max-h-[80vh] flex flex-col gap-0 overflow-hidden">
          <DialogHeader className="shrink-0">
            <DialogTitle className="text-base font-medium">
              {t('assistant.runtimePickerTitle' as TranslationKey)}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {t('assistant.runtimePickerDesc' as TranslationKey)}
            </DialogDescription>
          </DialogHeader>
          <div className="flex-1 min-h-0 overflow-y-auto mt-4 space-y-4 pr-1">
            {loadingModels ? (
              <div className="flex items-center justify-center py-8">
                <SpinnerGap size={18} className="animate-spin text-muted-foreground" />
              </div>
            ) : groups.length === 0 ? (
              <div className="rounded-md border border-border/50 bg-muted/30 p-4 text-center space-y-3">
                <p className="text-xs text-muted-foreground">
                  {t('assistant.runtimePickerEmpty' as TranslationKey)}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    onPickerOpenChange(false);
                    onConfigureProviders();
                  }}
                >
                  {t('assistant.runtimeConfigureProviders' as TranslationKey)}
                </Button>
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.provider_id} className="space-y-1.5">
                  <p className="text-[11px] font-medium text-muted-foreground px-1">
                    {group.provider_name}
                  </p>
                  <div className="space-y-1">
                    {group.models.map((m) => {
                      const isCurrent =
                        assistantRuntime?.providerId === group.provider_id
                        && assistantRuntime?.modelId === m.value;
                      return (
                        <Button
                          key={`${group.provider_id}:${m.value}`}
                          type="button"
                          variant="outline"
                          disabled={savingRoute}
                          onClick={async () => {
                            await onSelectRoute(group.provider_id, m.value);
                            onPickerOpenChange(false);
                          }}
                          className={`w-full h-auto justify-between px-3 py-2 text-left text-xs font-normal ${
                            isCurrent
                              ? "border-primary/50 bg-primary/5 text-foreground"
                              : "border-border/50 bg-card text-foreground"
                          }`}
                        >
                          <span className="truncate font-medium">{m.label}</span>
                          <span className="text-[10px] font-mono text-muted-foreground ml-2 shrink-0">
                            {m.value}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Heartbeat Card ──

interface CheckInCardProps {
  autoTriggerEnabled: boolean;
  onAutoTriggerChange: (enabled: boolean) => void;
  /**
   * Phase 3 Step 4 — heartbeat interval (in hours). When set the
   * select control is rendered below the description; when undefined
   * the control hides (e.g. legacy callers that don't supply it).
   * Min 1h enforced server-side.
   */
  intervalHours?: number;
  onIntervalChange?: (hours: number) => void;
  assistantRuntime?: AssistantRuntimeInfo;
  onConfigureProviders?: () => void;
  onChangeModel?: () => void;
  heartbeatStatus?: {
    actualStatus: string;
    checklistEmpty?: boolean;
    taskId: string | null;
    nextRun: string | null;
    lastRunStatus: string | null;
    lastRunResult?: string | null;
    lastRunError: string | null;
    lastRunDurationMs?: number | null;
    lastMeaningfulAlert?: {
      text: string;
      createdAt: string;
    } | null;
    lastDelivery?: {
      status: string;
      error: string | null;
      attemptCount: number;
      acceptedAt: string | null;
    } | null;
  };
  onRunNow?: () => void;
  runningNow?: boolean;
  onTestNotification?: () => void;
  testingNotification?: boolean;
  testNotificationStatus?: {
    status: 'queued' | 'delivered' | 'error';
    error?: string | null;
    attemptCount?: number;
    acceptedAt?: string | null;
  } | null;
}

export function CheckInCard({
  autoTriggerEnabled,
  onAutoTriggerChange,
  intervalHours,
  onIntervalChange,
  assistantRuntime,
  onConfigureProviders,
  onChangeModel,
  heartbeatStatus,
  onRunNow,
  runningNow,
  onTestNotification,
  testingNotification,
  testNotificationStatus,
}: CheckInCardProps) {
  const { t } = useTranslation();

  // Distinguish the 5+ actual heartbeat states explicitly instead of collapsing
  // all non-success states into a single vague "blocked" string.
  const pausedNoProvider = autoTriggerEnabled && (
    assistantRuntime?.status === 'no_provider'
    || (!assistantRuntime && heartbeatStatus?.lastRunStatus === 'skipped_no_provider')
  );
  const pausedPolicy = autoTriggerEnabled && !pausedNoProvider && (
    assistantRuntime?.status === 'interactive_only'
    || (!assistantRuntime && heartbeatStatus?.lastRunStatus === 'skipped_provider_policy')
  );
  const isChecklistEmpty = autoTriggerEnabled && !pausedNoProvider && !pausedPolicy && (
    heartbeatStatus?.lastRunStatus === 'skipped_empty'
    || (!heartbeatStatus?.lastRunStatus && heartbeatStatus?.checklistEmpty === true)
  );

  const runNowDisabledReason = pausedNoProvider
    ? t('assistant.heartbeatRunNowDisabledNoProvider' as TranslationKey)
    : pausedPolicy
      ? t('assistant.heartbeatRunNowDisabledPolicy' as TranslationKey)
      : undefined;

  const latestOutcome = (() => {
    if (!autoTriggerEnabled) return t('assistant.heartbeatDisabled' as TranslationKey);
    if (pausedNoProvider) return t('assistant.heartbeatPausedNoProviderTitle' as TranslationKey);
    if (pausedPolicy) return t('assistant.heartbeatPausedPolicyTitle' as TranslationKey);
    if (heartbeatStatus?.lastRunStatus === 'running') return t('assistant.heartbeatRunning' as TranslationKey);
    if (isChecklistEmpty) return t('assistant.heartbeatEmptyChecklist' as TranslationKey);
    if (heartbeatStatus?.lastRunStatus === 'succeeded' && heartbeatStatus.lastRunResult === 'silent') {
      return t('assistant.heartbeatNoReminder' as TranslationKey);
    }
    if (heartbeatStatus?.lastRunStatus === 'succeeded') return t('assistant.heartbeatAlerted' as TranslationKey);
    if (heartbeatStatus?.lastRunStatus === 'failed' || heartbeatStatus?.lastRunStatus === 'cancelled') {
      return t('assistant.heartbeatError' as TranslationKey);
    }
    if (heartbeatStatus?.lastRunStatus === 'skipped_reconcile_drift') {
      return t('assistant.heartbeatBlocked' as TranslationKey);
    }
    return heartbeatStatus?.actualStatus === 'active'
      ? t('assistant.heartbeatScheduled' as TranslationKey)
      : t('assistant.heartbeatBlocked' as TranslationKey);
  })();

  const statusBoxTone = pausedNoProvider || pausedPolicy
    ? 'border-status-warning-border bg-status-warning-muted/40'
    : (heartbeatStatus?.lastRunStatus === 'failed' || heartbeatStatus?.lastRunStatus === 'cancelled')
      ? 'border-status-error-border bg-status-error-muted/30'
      : 'border-border/50';

  // v12 layout: title + Switch on the top row only; description and
  // status get full card width below. v13 (Step 4) adds an interval
  // picker (24 / 12 / 6 / 1 hours) when `intervalHours` + the change
  // callback are supplied — the only NEW user-facing control on this
  // card after Step 4. Hidden when the toggle is off (no interval to
  // configure when heartbeat won't run).
  return (
    <div className="rounded-lg bg-card border border-border/50 p-5 space-y-2.5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-base font-medium">{t('assistant.heartbeatTitle')}</h2>
        <Switch checked={autoTriggerEnabled} onCheckedChange={onAutoTriggerChange} />
      </div>
      <p className="text-xs text-muted-foreground leading-relaxed">
        {t('assistant.heartbeatDesc')}
      </p>
      <p className="text-[11px] text-muted-foreground">
        {t('assistant.heartbeatCostNotice' as TranslationKey)}
      </p>
      {autoTriggerEnabled && typeof intervalHours === 'number' && onIntervalChange && (
        <div className="flex items-center justify-between gap-3 pt-1">
          <span className="text-xs text-muted-foreground">
            {t('assistant.heartbeatInterval' as TranslationKey)}
          </span>
          <Select
            value={String(intervalHours)}
            onValueChange={(v) => onIntervalChange(parseInt(v, 10) || 24)}
          >
            <SelectTrigger className="w-auto text-xs h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="1">{t('assistant.heartbeatInterval1h' as TranslationKey)}</SelectItem>
              <SelectItem value="6">{t('assistant.heartbeatInterval6h' as TranslationKey)}</SelectItem>
              <SelectItem value="12">{t('assistant.heartbeatInterval12h' as TranslationKey)}</SelectItem>
              <SelectItem value="24">{t('assistant.heartbeatInterval24h' as TranslationKey)}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}
      <div className={`rounded-md border px-3 py-2.5 text-[11px] text-muted-foreground space-y-1.5 ${statusBoxTone}`}>
        <p className={pausedNoProvider || pausedPolicy ? "font-medium text-status-warning-foreground" : "text-foreground"}>
          {latestOutcome}
        </p>
        {pausedNoProvider && (
          <div className="space-y-2">
            <p className="leading-relaxed">
              {t('assistant.heartbeatPausedNoProviderDesc' as TranslationKey)}
            </p>
            {onConfigureProviders && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={onConfigureProviders}>
                {t('assistant.runtimeConfigureProviders' as TranslationKey)}
              </Button>
            )}
          </div>
        )}
        {pausedPolicy && (
          <div className="space-y-2">
            <p className="leading-relaxed">
              {t('assistant.heartbeatPausedPolicyDesc' as TranslationKey)}
            </p>
            {onChangeModel && (
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={onChangeModel}>
                {t('assistant.heartbeatChooseOtherModel' as TranslationKey)}
              </Button>
            )}
          </div>
        )}
        {autoTriggerEnabled && !pausedNoProvider && !pausedPolicy && (
          <>
          {heartbeatStatus?.nextRun && (
            <p>{t('assistant.heartbeatNextRun' as TranslationKey)}: {new Date(heartbeatStatus.nextRun).toLocaleString()}</p>
          )}
          {heartbeatStatus?.lastRunStatus && (
            <p>{t('assistant.heartbeatLastResult' as TranslationKey)}: {heartbeatStatus.lastRunStatus}</p>
          )}
          {typeof heartbeatStatus?.lastRunDurationMs === 'number' && (
            <p>{t('assistant.heartbeatDuration' as TranslationKey)}: {heartbeatStatus.lastRunDurationMs} ms</p>
          )}
          {heartbeatStatus?.lastRunError && (
            <p className="text-status-error-foreground">{heartbeatStatus.lastRunError}</p>
          )}
          {heartbeatStatus?.lastMeaningfulAlert && (
            <p>
              {t('assistant.heartbeatLastAlert' as TranslationKey)}: {heartbeatStatus.lastMeaningfulAlert.text}
              {` · ${new Date(heartbeatStatus.lastMeaningfulAlert.createdAt).toLocaleString()}`}
            </p>
          )}
          {heartbeatStatus?.lastDelivery && (
            <p>
              {t('assistant.heartbeatDelivery' as TranslationKey)}: {heartbeatStatus.lastDelivery.status}
              {` · ${t('assistant.heartbeatDeliveryAttempts' as TranslationKey)}: ${heartbeatStatus.lastDelivery.attemptCount}`}
              {heartbeatStatus.lastDelivery.error ? ` · ${heartbeatStatus.lastDelivery.error}` : ''}
            </p>
          )}
          </>
        )}
      </div>
      {autoTriggerEnabled && heartbeatStatus?.taskId && onRunNow && (
        <span className="inline-block" title={runNowDisabledReason}>
          <Button
            variant="outline"
            size="sm"
            onClick={onRunNow}
            disabled={runningNow || pausedNoProvider || pausedPolicy}
          >
            {runningNow ? <SpinnerGap size={14} className="animate-spin" /> : null}
            {t('assistant.heartbeatRunNow' as TranslationKey)}
          </Button>
        </span>
      )}
      {onTestNotification && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button variant="outline" size="sm" onClick={onTestNotification} disabled={testingNotification}>
            {testingNotification ? <SpinnerGap size={14} className="animate-spin" /> : null}
            {t('assistant.testSystemNotification' as TranslationKey)}
          </Button>
          {testNotificationStatus?.status === 'queued' && (
            <span className="text-[11px] text-muted-foreground">
              {t('assistant.testNotificationQueued' as TranslationKey)}
            </span>
          )}
          {testNotificationStatus?.status === 'delivered' && (
            <span className="text-[11px] text-status-success-foreground">
              {t('assistant.testNotificationAccepted' as TranslationKey)}
              {testNotificationStatus.acceptedAt ? ` · ${new Date(testNotificationStatus.acceptedAt).toLocaleTimeString()}` : ''}
            </span>
          )}
          {testNotificationStatus?.status === 'error' && (
            <span className="text-[11px] text-status-error-foreground">
              {testNotificationStatus.error === NATIVE_NOTIFICATION_ERROR.macosUnsignedDevelopment
                ? t('assistant.testNotificationMacDev' as TranslationKey)
                : `${t('assistant.testNotificationFailed' as TranslationKey)}${testNotificationStatus.error ? `: ${testNotificationStatus.error}` : ''}`}
            </span>
          )}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        {t('assistant.testNotificationHint' as TranslationKey)}
      </p>
      <p className="text-[11px] text-muted-foreground">
        {t('assistant.editHeartbeatHint')}
      </p>
    </div>
  );
}
