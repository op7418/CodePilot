"use client";

/**
 * One-time privacy & terms notice shown the first time the user selects
 * Antigravity Runtime (Phase 5 checklist).
 *
 * Explains honestly that conversation data is governed by Google Antigravity's
 * own terms and the model-training opt-out toggle lives in Antigravity's
 * settings — never managed by CodePilot.
 */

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
import { useTranslation } from "@/hooks/useTranslation";
import type { TranslationKey } from "@/i18n";

export const ANTIGRAVITY_TERMS_NOTICE_STORAGE_KEY = "codepilot.antigravity.terms_notice_ack.v1";

export function hasAcknowledgedAntigravityNotice(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(ANTIGRAVITY_TERMS_NOTICE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function acknowledgeAntigravityNotice(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(ANTIGRAVITY_TERMS_NOTICE_STORAGE_KEY, "1");
  } catch {
    // ignore storage failures
  }
}

interface AntigravityFirstUseDialogProps {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function AntigravityFirstUseDialog({
  open,
  onConfirm,
  onCancel,
}: AntigravityFirstUseDialogProps) {
  const { t } = useTranslation();

  return (
    <AlertDialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) onCancel(); }}>
      <AlertDialogContent data-testid="antigravity-first-use-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t("antigravityNotice.title" as TranslationKey)}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t("antigravityNotice.body" as TranslationKey)}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>
            {t("antigravityNotice.cancel" as TranslationKey)}
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              acknowledgeAntigravityNotice();
              onConfirm();
            }}
          >
            {t("antigravityNotice.confirm" as TranslationKey)}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
