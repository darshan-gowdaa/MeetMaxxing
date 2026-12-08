import { useState, useEffect } from "react";
import { RiAlertLine as ShieldAlert } from "@remixicon/react";
import { M3eBadge } from "@m3e/react/badge";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eIconButton } from "@m3e/react/icon-button";
import { M3eLoading } from "../atoms/M3eLoading";
import type { EngineStatus } from "../../types";
import { normalizeEngineDisplay, toFriendlyError } from "../../utils/errors";

interface HeaderProps {
  authToken?: string;
  userProfile?: { email: string; name: string } | null;
  meetingId?: string;
  isEnded?: boolean;
  elapsedTime?: string;
  triggerAction?: (action: string) => void;
  isEnding?: boolean;
  poweredBy?: string;
  engineStatus?: EngineStatus | null;
  availableUpdate?: { version: string } | null;
  onOpenUpdate?: () => void;
  onSignOut?: () => void | Promise<void>;
  onOpenUrl?: (urlOrPath: string) => void;
}

export function Header({
  authToken,
  userProfile,
  meetingId,
  isEnded,
  elapsedTime,
  triggerAction,
  isEnding,
  poweredBy,
  engineStatus,
  availableUpdate,
  onOpenUpdate,
  onSignOut,
  onOpenUrl,
}: HeaderProps) {
  const [confirmSignOut, setConfirmSignOut] = useState(false);

  useEffect(() => {
    setConfirmSignOut(false);
  }, [authToken, meetingId]);

  const parsedEngine = normalizeEngineDisplay(poweredBy);
  const isCustomKey = Boolean(engineStatus?.isByok ?? parsedEngine.isCustomKey);
  const missingCustomKey = Boolean(engineStatus?.missingByokKey);
  const displayEngine = missingCustomKey ? "Add AI Key" : parsedEngine.label;

  const isLive = Boolean(meetingId && !isEnded);
  const statusLabel = !authToken ? "Signed out" : isLive ? "Live" : isEnded ? "Ended" : "Idle";
  const accountLabel = userProfile?.email || userProfile?.name || "";

  const handleSignOutClick = () => {
    if (isLive) {
      setConfirmSignOut((prev) => !prev);
      return;
    }
    onSignOut?.();
  };

  return (
    <header className="flex flex-col px-3 py-2.5 mx-2.5 mt-2.5 mb-1 bg-surface-container border border-border shrink-0 shadow-lg z-10 rounded-[22px] box-border transition-all">
      {/* Row 1: Brand + Live Status + Primary Controls (guaranteed zero overflow at 380px) */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-1.5 font-bold text-[15px] tracking-tight text-primary min-w-0">
          <span className="text-primary flex items-center justify-center text-base shrink-0">
            <i className="ri-sparkling-2-fill" />
          </span>
          <span className="truncate">MeetMaxxing</span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div
            id="status-badge"
            className={`flex items-center gap-1 px-2 py-0.5 rounded-full text-[9px] font-extrabold tracking-[0.08em] uppercase transition-colors shrink-0 border ${
              isLive
                ? "bg-success-container text-on-success-container border-success/30 shadow-sm"
                : !authToken
                  ? "bg-warning-container text-on-warning-container border-warning/30"
                  : "bg-surface-container-high text-text-muted border-border"
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                isLive ? "bg-success animate-pulse" : !authToken ? "bg-warning" : "bg-text-muted"
              }`}
            />
            <span>{statusLabel}</span>
          </div>

          {meetingId && (
            <div
              id="timer"
              className="text-[11px] font-mono font-bold tracking-wide text-text bg-surface-container-high px-2 py-0.5 rounded-full border border-border shrink-0"
            >
              {elapsedTime}
            </div>
          )}

          {isLive && triggerAction && (
            <M3eButton
              variant="tonal"
              size="extra-small"
              disabled={isEnding}
              aria-label="End Meeting & Process Summary"
              title="End Meeting & Process Summary"
              style={{
                ["--m3e-tonal-button-container-color" as string]: "var(--risk-container)",
                ["--m3e-tonal-button-label-text-color" as string]: "var(--on-risk-container)",
              }}
              onClick={() => triggerAction("REQUEST_END_MEETING")}
            >
              {isEnding ? (
                <span className="inline-flex items-center gap-1">
                  <M3eLoading size="xs" className="text-on-risk-container" />
                  <span>Stopping</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 font-bold">
                  <i className="ri-stop-mini-fill text-xs" />
                  <span>Stop</span>
                </span>
              )}
            </M3eButton>
          )}

          {authToken && onSignOut && (
            <M3eIconButton
              size="extra-small"
              aria-label={accountLabel ? `Sign out (${accountLabel})` : "Sign out"}
              title={accountLabel ? `Signed in as ${accountLabel} — Sign out` : "Sign out"}
              onClick={handleSignOutClick}
            >
              <i className="ri-logout-box-r-line text-[14px] text-text-muted" />
            </M3eIconButton>
          )}
        </div>
      </div>

      {/* Row 2: Active AI Engine / Account Summary + Update Chip */}
      {(authToken || availableUpdate) && (
        <div className="flex items-center justify-between gap-2 pt-1.5 mt-1.5 border-t border-border/60 min-w-0">
          {authToken ? (
            <button
              type="button"
              onClick={() => onOpenUrl?.("/settings/api-keys")}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border min-w-0 max-w-[235px] transition-colors cursor-pointer hover:brightness-110 ${
                missingCustomKey
                  ? "bg-risk-container text-on-risk-container border-risk/30"
                  : isCustomKey
                    ? "bg-warning-container/60 text-on-warning-container border-warning/30"
                    : "bg-primary-dim text-primary border-primary/20"
              }`}
              title={
                missingCustomKey
                  ? "Custom Key mode needs an active provider key (Click to configure)"
                  : `${isCustomKey ? "Custom Key Engine" : "Active AI Engine"}: ${displayEngine} (Click to configure)`
              }
            >
              <i
                className={
                  missingCustomKey
                    ? "ri-error-warning-fill text-[10px] shrink-0"
                    : isCustomKey
                      ? "ri-key-2-fill text-[10px] shrink-0"
                      : "ri-sparkling-fill text-[10px] shrink-0"
                }
              />
              <span className="truncate">
                {missingCustomKey
                  ? "Key Needed · Setup"
                  : isCustomKey
                    ? `Custom Key: ${displayEngine}`
                    : displayEngine}
              </span>
            </button>
          ) : (
            <span className="text-[10px] text-text-muted truncate">Ready when you sign in</span>
          )}

          <div className="flex items-center gap-1.5 shrink-0 min-w-0">
            {!isLive && accountLabel && (
              <span
                className="text-[10px] text-text-muted truncate max-w-[115px]"
                title={accountLabel}
              >
                {accountLabel}
              </span>
            )}
            {availableUpdate && (
              <button
                type="button"
                onClick={onOpenUpdate}
                title={`Update available: v${availableUpdate.version}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-primary-container text-on-primary-container border border-primary/30 hover:brightness-110 transition-all shrink-0 cursor-pointer"
              >
                <M3eBadge
                  size="small"
                  style={{ ["--m3e-badge-container-color" as string]: "var(--primary)" }}
                />
                <span>v{availableUpdate.version}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Confirmation guard if user clicks Sign out mid-call */}
      {confirmSignOut && (
        <div className="flex items-center justify-between gap-2 pt-2 mt-2 border-t border-risk/30 text-[11px]">
          <span className="text-on-risk-container font-medium truncate">Sign out during active call?</span>
          <div className="flex items-center gap-1 shrink-0">
            <M3eButton
              variant="text"
              size="extra-small"
              onClick={() => setConfirmSignOut(false)}
            >
              Cancel
            </M3eButton>
            <M3eButton
              variant="filled"
              size="extra-small"
              style={{
                ["--m3e-filled-button-container-color" as string]: "var(--risk)",
                ["--m3e-filled-button-label-text-color" as string]: "var(--on-risk)",
              }}
              onClick={() => {
                setConfirmSignOut(false);
                onSignOut?.();
              }}
            >
              Sign out
            </M3eButton>
          </div>
        </div>
      )}
    </header>
  );
}

export function Footer({
  meetingId,
  isEnded,
  openUrl,
}: {
  meetingId?: string;
  isEnded?: boolean;
  poweredBy?: string;
  openUrl?: (path: string) => void;
}) {
  if (!meetingId || isEnded) return null;

  return (
    <footer className="px-3 py-2 mx-2.5 mb-1 mt-1 border border-border bg-surface-container flex flex-col justify-center shrink-0 shadow-lg rounded-[22px] transition-all">
      <M3eButton
        variant="tonal"
        size="small"
        style={{ width: "100%" }}
        onClick={() => openUrl?.(`/meetings/${meetingId}`)}
      >
        <i slot="icon" className="ri-layout-masonry-fill text-base" />
        Open Intelligence Dashboard
        <i slot="trailing-icon" className="ri-arrow-right-up-line text-sm opacity-75" />
      </M3eButton>
    </footer>
  );
}

export function ErrorBanner({
  errorMessage,
  clearError,
  openUrl,
}: {
  errorMessage?: string;
  clearError?: () => void;
  openUrl?: (path: string) => void;
}) {
  if (!errorMessage) return null;
  const cleanMessage = toFriendlyError(errorMessage);
  const isKeyError =
    cleanMessage.includes("limit") ||
    cleanMessage.includes("AI key") ||
    cleanMessage.includes("provider") ||
    cleanMessage.includes("Settings");

  return (
    <M3eCard
      variant="filled"
      className="mb-2.5 shrink-0"
      style={{
        display: "block",
        ["--m3e-card-container-color" as string]: "var(--risk-container)",
        ["--m3e-card-shape" as string]: "20px",
      }}
    >
      <div className="p-3.5 flex flex-col gap-2.5 text-[12.5px] text-on-risk-container relative">
        <div className="flex items-start gap-2.5 w-full">
          <ShieldAlert className="w-[18px] h-[18px] text-risk shrink-0 mt-0.5" />
          <div className="flex flex-col gap-0.5 pr-7 flex-1 min-w-0">
            <span className="font-bold text-on-risk-container tracking-tight text-[13px]">
              Attention needed
            </span>
            <span className="leading-relaxed opacity-95 break-words">{cleanMessage}</span>
          </div>
          {clearError && (
            <div className="absolute top-2 right-2">
              <M3eIconButton
                size="extra-small"
                aria-label="Dismiss error"
                title="Dismiss"
                onClick={clearError}
              >
                <i className="ri-close-line text-base text-on-risk-container" />
              </M3eIconButton>
            </div>
          )}
        </div>

        {isKeyError && (
          <div className="pl-[28px] w-full">
            <M3eButton
              variant="filled"
              size="extra-small"
              style={{
                ["--m3e-filled-button-container-color" as string]: "var(--risk)",
                ["--m3e-filled-button-label-text-color" as string]: "var(--on-risk)",
              }}
              onClick={() => openUrl?.("/settings/api-keys")}
            >
              <i slot="icon" className="ri-key-2-fill text-xs" />
              Manage AI Keys
            </M3eButton>
          </div>
        )}
      </div>
    </M3eCard>
  );
}
