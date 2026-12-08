import { useState, useEffect, useCallback } from "react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eLoading } from "../atoms/M3eLoading";
import type { EngineStatus } from "../../types";
import { normalizeEngineDisplay } from "../../utils/errors";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function MissingKeyPrompt({
  onOpenUrl,
  compact = false,
}: {
  onOpenUrl: (pathOrUrl: string) => void;
  compact?: boolean;
}) {
  return (
    <M3eCard
      variant="outlined"
      className={compact ? "mb-2 shrink-0 text-left" : "w-full max-w-[260px] text-left shrink-0"}
      style={{
        display: "block",
        ["--m3e-card-container-color" as string]: "var(--md-sys-color-tertiary-container, var(--warning-container))",
        ["--m3e-card-outline-color" as string]: "var(--warning)",
        ["--m3e-card-shape" as string]: "20px",
      }}
    >
      <div className="p-3 flex flex-col gap-2 text-on-warning-container">
        <div className="flex items-start gap-2">
          <span className="w-7 h-7 rounded-xl bg-warning/20 text-warning flex items-center justify-center shrink-0 mt-0.5">
            <i className="ri-key-2-fill text-sm" />
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[12.5px] font-bold leading-tight">Custom AI Key Needed</span>
            <span className="text-[11px] opacity-90 leading-snug">
              Custom Key mode is active, but no verified key is configured yet.
            </span>
          </div>
        </div>
        <M3eButton
          variant="filled"
          size="extra-small"
          style={{ width: "100%" }}
          onClick={() => onOpenUrl("/settings/api-keys")}
        >
          <i slot="icon" className="ri-settings-4-line text-xs" />
          Configure AI Key
        </M3eButton>
      </div>
    </M3eCard>
  );
}

export function IdleState({
  poweredBy,
  engineStatus,
  consentGiven,
  meetingDetected,
  userEmail,
  onGrantConsent,
  onSyncMeeting,
  onOpenUrl,
  onSignOut,
}: {
  poweredBy?: string;
  engineStatus?: EngineStatus | null;
  consentGiven?: boolean;
  meetingDetected?: boolean;
  userEmail?: string;
  onGrantConsent?: () => void;
  onSyncMeeting?: () => Promise<void> | void;
  onOpenUrl: (pathOrUrl: string) => void;
  onSignOut?: () => void;
}) {
  const [checkingMeet, setCheckingMeet] = useState(false);
  const parsedEngine = normalizeEngineDisplay(poweredBy);
  const isCustomKey = Boolean(engineStatus?.isByok ?? parsedEngine.isCustomKey);
  const missingCustomKey = Boolean(engineStatus?.missingByokKey);
  const engineLabel = isCustomKey ? `Custom Key: ${parsedEngine.label}` : parsedEngine.label;

  const handleSyncCheck = async () => {
    if (!onSyncMeeting || checkingMeet) return;
    setCheckingMeet(true);
    try {
      await onSyncMeeting();
    } finally {
      setCheckingMeet(false);
    }
  };

  if (meetingDetected && !consentGiven) {
    return (
      <div className="h-full w-full overflow-y-auto custom-scrollbar">
        <div
          id="idle-state"
          className="flex flex-col items-center justify-center min-h-full w-full gap-4 text-center p-5 bg-surface rounded-[28px] border border-border box-border"
        >
          <div className="w-14 h-14 rounded-[20px] bg-primary/10 border border-primary/20 flex items-center justify-center transition-colors">
            <i className="ri-shield-check-line text-3xl text-primary animate-pulse" />
          </div>
          <div className="space-y-1">
            <p className="text-[19px] font-bold tracking-tight text-text leading-tight">Meeting Active</p>
            <p className="text-[12.5px] text-text-muted max-w-[240px] leading-relaxed">
              Allow MeetMaxxing to transcribe live captions and deliver real-time AI suggestions for this call.
            </p>
          </div>

          {missingCustomKey ? (
            <MissingKeyPrompt onOpenUrl={onOpenUrl} />
          ) : poweredBy ? (
            <div
              className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold border ${
                isCustomKey
                  ? "bg-warning-container/60 text-on-warning-container border-warning/30"
                  : "bg-primary-dim text-primary border-primary/25"
              }`}
            >
              <i className={isCustomKey ? "ri-key-2-fill text-xs" : "ri-sparkling-fill text-xs"} />
              <span className="truncate max-w-[220px]">Active: {engineLabel}</span>
            </div>
          ) : null}

          <div className="w-full max-w-[240px] flex flex-col gap-2 mt-1">
            <M3eButton variant="filled" size="medium" style={{ width: "100%" }} onClick={onGrantConsent}>
              <i slot="icon" className="ri-check-line text-base" />
              Allow &amp; Start Copilot
            </M3eButton>
          </div>
        </div>
      </div>
    );
  }

  if (meetingDetected && consentGiven) {
    return (
      <div className="h-full w-full overflow-y-auto custom-scrollbar">
        <div
          id="idle-state"
          className="flex flex-col items-center justify-center min-h-full w-full gap-4 text-center p-5 bg-surface rounded-[28px] border border-border box-border"
        >
          <M3eLoading size="md" className="text-primary" />
          <div className="space-y-1">
            <p className="text-[18px] font-bold tracking-tight text-text leading-tight">Starting Copilot…</p>
            <p className="text-[12.5px] text-text-muted max-w-[230px] leading-relaxed">
              Connecting your live Google Meet session and initializing AI insights.
            </p>
          </div>
          {onSyncMeeting && (
            <M3eButton variant="outlined" size="small" disabled={checkingMeet} onClick={handleSyncCheck}>
              {checkingMeet ? "Checking..." : "Re-sync Meet session"}
            </M3eButton>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-y-auto custom-scrollbar">
      <div
        id="idle-state"
        className="flex flex-col items-center justify-center min-h-full w-full gap-3.5 text-center p-5 bg-surface rounded-[28px] border border-border box-border"
      >
        <div className="w-14 h-14 rounded-[20px] bg-surface-container-high border border-border flex items-center justify-center transition-colors">
          <i className="ri-vidicon-line text-2xl text-text-muted" />
        </div>
        <div className="space-y-1">
          <p className="text-[18px] font-bold tracking-tight text-text leading-tight">Not in a Meeting</p>
          <p className="text-[12px] text-text-muted max-w-[230px] leading-relaxed">
            Join a Google Meet call to activate MeetMaxxing AI Copilot
          </p>
        </div>

        {missingCustomKey ? (
          <MissingKeyPrompt onOpenUrl={onOpenUrl} />
        ) : poweredBy ? (
          <button
            type="button"
            onClick={() => onOpenUrl("/settings/api-keys")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-semibold border transition-all hover:brightness-110 cursor-pointer ${
              isCustomKey
                ? "bg-warning-container/60 text-on-warning-container border-warning/30"
                : "bg-primary-dim text-primary border-primary/25"
            }`}
            title="Configure AI model preferences"
          >
            <i className={isCustomKey ? "ri-key-2-fill text-xs" : "ri-sparkling-fill text-xs"} />
            <span className="truncate max-w-[210px]">Active: {engineLabel}</span>
          </button>
        ) : null}

        <div className="flex flex-col gap-2 w-full max-w-[250px] mt-1">
          <button
            type="button"
            onClick={() => onOpenUrl("https://meet.google.com")}
            className="flex items-center gap-2.5 bg-primary-container border border-border hover:brightness-110 active:opacity-80 transition-all rounded-2xl p-2.5 text-xs font-semibold text-on-primary-container cursor-pointer group w-full text-left"
          >
            <span className="w-5 h-5 rounded-full bg-surface text-primary flex items-center justify-center shrink-0 font-bold">
              1
            </span>
            <span>Open Google Meet</span>
            <i className="ri-external-link-line ml-auto opacity-75 group-hover:opacity-100 transition-opacity" />
          </button>

          {consentGiven ? (
            <div className="flex items-center gap-2.5 bg-success-container/60 border border-success/30 rounded-2xl p-2.5 text-xs font-semibold text-on-success-container">
              <span className="w-5 h-5 rounded-full bg-success text-on-success flex items-center justify-center shrink-0 text-[10px]">
                <i className="ri-check-line font-bold" />
              </span>
              <span>Consent Granted</span>
              <i className="ri-shield-check-fill ml-auto text-success text-sm opacity-90" />
            </div>
          ) : (
            <button
              type="button"
              onClick={onGrantConsent}
              className="flex items-center gap-2.5 bg-surface-container-high border border-border hover:bg-surface-container-highest rounded-2xl p-2.5 text-xs font-semibold text-text cursor-pointer transition-all w-full text-left group"
            >
              <span className="w-5 h-5 rounded-full bg-surface text-text-muted group-hover:bg-primary group-hover:text-on-primary flex items-center justify-center shrink-0 transition-colors font-bold">
                2
              </span>
              <span>Give Consent</span>
              <span className="ml-auto text-[10px] bg-primary text-on-primary px-2 py-0.5 rounded-full font-bold">
                Allow
              </span>
            </button>
          )}

          <div className="flex items-center gap-2.5 bg-surface-container-low border border-border rounded-2xl p-2.5 text-xs font-semibold text-text">
            <span className="w-5 h-5 rounded-full bg-surface-container-high text-text-muted flex items-center justify-center shrink-0 font-bold">
              3
            </span>
            <span>Copilot auto activates</span>
          </div>
        </div>

        <div className="w-full max-w-[250px] flex flex-col gap-2 mt-1">
          <M3eButton
            variant="tonal"
            size="small"
            style={{ width: "100%" }}
            onClick={() => onOpenUrl("/")}
          >
            <i slot="icon" className="ri-layout-masonry-line text-sm" />
            Open Dashboard
          </M3eButton>

          {onSyncMeeting && (
            <M3eButton
              variant="text"
              size="extra-small"
              disabled={checkingMeet}
              onClick={handleSyncCheck}
            >
              <i slot="icon" className={checkingMeet ? "ri-loader-4-line animate-spin text-xs" : "ri-refresh-line text-xs"} />
              {checkingMeet ? "Checking tabs..." : "In a call? Check active Meet tab"}
            </M3eButton>
          )}
        </div>

        {(userEmail || onSignOut) && (
          <div className="w-full max-w-[250px] pt-2 mt-1 border-t border-border/60 flex items-center justify-between gap-2 text-[11px] text-text-muted">
            <span className="truncate" title={userEmail}>
              {userEmail || "Signed in"}
            </span>
            {onSignOut && (
              <M3eButton variant="text" size="extra-small" onClick={onSignOut}>
                Sign out
              </M3eButton>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ExpiredState({
  onOpenUrl,
  onRefreshSession,
  onSignOut,
}: {
  onOpenUrl: (pathOrUrl: string) => void;
  onRefreshSession?: () => Promise<{ ok: boolean; state?: string }>;
  onSignOut?: () => void;
}) {
  const [retrying, setRetrying] = useState(false);

  const handleRetry = async () => {
    if (!onRefreshSession || retrying) return;
    setRetrying(true);
    try {
      await onRefreshSession();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="h-full w-full overflow-y-auto custom-scrollbar">
      <div className="flex flex-col items-center justify-center min-h-full w-full gap-4 text-center p-6 bg-surface rounded-[28px] border border-border box-border">
        <div className="w-16 h-16 rounded-[22px] bg-risk-container border border-border flex items-center justify-center">
          <i className="ri-error-warning-line text-3xl text-risk" />
        </div>
        <div className="space-y-1">
          <p className="text-[19px] font-bold tracking-tight text-text leading-tight">Session expired</p>
          <p className="text-[12.5px] text-text-muted max-w-[230px] leading-relaxed">
            Your authentication session timed out. Sign in again to reactivate your AI meeting copilot.
          </p>
        </div>
        <div className="flex flex-col gap-2 w-full max-w-[240px]">
          <M3eButton
            variant="filled"
            size="medium"
            style={{ width: "100%" }}
            onClick={() => onOpenUrl("/extension-auth")}
          >
            <i slot="icon" className="ri-login-box-line text-[15px]" />
            Log in again
          </M3eButton>
          {onRefreshSession && (
            <M3eButton
              variant="tonal"
              size="small"
              disabled={retrying}
              style={{ width: "100%" }}
              onClick={handleRetry}
            >
              {retrying ? "Refreshing..." : "Retry session refresh"}
            </M3eButton>
          )}
          {onSignOut && (
            <M3eButton variant="text" size="extra-small" onClick={onSignOut}>
              Switch account / Sign out
            </M3eButton>
          )}
        </div>
      </div>
    </div>
  );
}

export function EndedState({
  meetingId,
  meetingTitle,
  onReset,
  onOpenUrl,
}: {
  meetingId: string;
  meetingTitle: string;
  onReset?: () => void;
  onOpenUrl: (pathOrUrl: string) => void;
}) {
  const isCanonicalMeeting = UUID_RE.test(meetingId || "");
  const targetPath = isCanonicalMeeting ? `/meetings/${meetingId}` : "/";
  const [opened, setOpened] = useState(false);
  const [countdown, setCountdown] = useState(isCanonicalMeeting ? 5 : 0);

  const openDashboard = useCallback(() => {
    if (opened) return;
    setOpened(true);
    onOpenUrl(targetPath);
  }, [opened, onOpenUrl, targetPath]);

  useEffect(() => {
    if (opened || !isCanonicalMeeting) return;
    if (countdown > 0) {
      const t = setTimeout(() => setCountdown((c) => c - 1), 1000);
      return () => clearTimeout(t);
    }
    openDashboard();
  }, [countdown, opened, isCanonicalMeeting, openDashboard]);

  return (
    <div className="h-full w-full overflow-y-auto custom-scrollbar">
      <div
        id="ended-state"
        className="flex flex-col items-center justify-center min-h-full w-full gap-4 p-5 text-center bg-surface rounded-[28px] border border-border box-border"
      >
        <div className="relative w-28 h-28 flex items-center justify-center shrink-0">
          <div className="absolute inset-0 rounded-full border-[5px] border-success-container" />
          <div className="relative z-10 w-22 h-22 rounded-full bg-success flex items-center justify-center shadow-md">
            <i className="ri-check-line text-[52px] text-on-success font-bold leading-none" />
          </div>
        </div>
        <div className="space-y-1.5">
          <h2 className="text-[26px] font-bold tracking-tight text-text leading-none">Complete</h2>
          <p className="text-[13px] font-medium text-text-muted max-w-[250px] leading-relaxed mx-auto">
            {isCanonicalMeeting
              ? "AI has processed your transcript into a full intelligence report."
              : "Your local session ended cleanly."}
            {isCanonicalMeeting && !opened && countdown > 0 && (
              <>
                <br />
                <span className="text-primary font-bold mt-1.5 inline-block">
                  Opening dashboard in {countdown}s...
                </span>
              </>
            )}
          </p>
        </div>
        <div className="flex flex-col items-center gap-3 w-full max-w-[250px] mt-1">
          <M3eButton
            variant="filled"
            size="medium"
            style={{ width: "100%" }}
            onClick={openDashboard}
          >
            <i slot="icon" className="ri-layout-masonry-fill text-base" />
            Open Dashboard
            <i slot="trailing-icon" className="ri-arrow-right-line text-sm opacity-75" />
          </M3eButton>
          <div className="w-full h-[1px] bg-border" />
          <p id="meeting-title-hint" className="text-[12px] text-text-muted font-semibold tracking-wide w-full truncate">
            {opened ? `Opened: ${meetingTitle}` : `Ended: ${meetingTitle}`}
          </p>
          {onReset && (
            <M3eButton
              variant="outlined"
              size="small"
              onClick={() => {
                setOpened(true);
                onReset();
              }}
            >
              Return to Idle
            </M3eButton>
          )}
        </div>
      </div>
    </div>
  );
}
