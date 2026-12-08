import { useState, useEffect, useRef } from "react";
import { M3eBadge } from "@m3e/react/badge";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eDialog, type M3eDialogElement } from "@m3e/react/dialog";
import { M3eDivider } from "@m3e/react/divider";
import { M3eIconButton } from "@m3e/react/icon-button";
import type { ReleaseUpdateInfo } from "../../types";
import { MarkdownView } from "../atoms/MarkdownView";

interface UpdatePromptProps {
  update: ReleaseUpdateInfo | null;
  latestRelease?: ReleaseUpdateInfo | null;
  appVersion: string;
  isFxBrowser: boolean;
  isAuthenticated: boolean;
  isInMeeting: boolean;
  updateStatusText?: string;
  onDownload: (url: string) => void;
  onDismiss: (mode: "snooze" | "ignore", version?: string) => void;
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
}

export function UpdatePrompt({
  update,
  latestRelease,
  appVersion,
  isFxBrowser,
  isAuthenticated,
  isInMeeting,
  updateStatusText,
  onDownload,
  onDismiss,
  dialogOpen,
  setDialogOpen,
}: UpdatePromptProps) {
  const [downloadStarted, setDownloadStarted] = useState(false);
  const autoOpenedVersionRef = useRef<string>("");
  const pendingDismissRef = useRef<{ mode: "snooze" | "ignore"; version?: string } | null>(null);
  const dialogRef = useRef<M3eDialogElement | null>(null);

  const activeRelease = update || latestRelease || null;
  const isNewUpdate = Boolean(update);

  useEffect(() => {
    setDownloadStarted(false);
    if (
      update?.version &&
      isAuthenticated &&
      !isInMeeting &&
      autoOpenedVersionRef.current !== update.version
    ) {
      autoOpenedVersionRef.current = update.version;
      setDialogOpen(true);
    }
  }, [update?.version, isAuthenticated, isInMeeting, setDialogOpen]);

  // Synchronize M3eDialog open state safely after custom element connects
  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg || !dlg.isConnected) return;
    if (dialogOpen && !dlg.open) {
      void dlg.show().catch(() => {});
    } else if (!dialogOpen && dlg.open) {
      void dlg.hide().catch(() => {});
    }
  }, [dialogOpen, activeRelease?.version]);

  const publishedDate = activeRelease?.publishedAt
    ? new Date(activeRelease.publishedAt).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : "";

  const handleDownload = () => {
    if (!activeRelease) return;
    setDownloadStarted(true);
    let url = activeRelease.downloadUrl || activeRelease.releaseUrl;
    const filename = url.split('/').pop() || '';
    const wrongBrowser = isFxBrowser ? /chrome|chromium/i.test(filename) : /firefox/i.test(filename);
    if (wrongBrowser) {
      url = /meetmaxxing-(firefox|chrome)\.zip$/i.test(url)
        ? url.replace(/meetmaxxing-(firefox|chrome)\.zip$/i, `meetmaxxing-${isFxBrowser ? 'firefox' : 'chrome'}.zip`)
        : activeRelease.releaseUrl;
    }
    onDownload(url);
  };

  const handleDismissAfterClose = (mode: "snooze" | "ignore") => {
    if (!update) {
      setDialogOpen(false);
      return;
    }
    pendingDismissRef.current = { mode, version: update.version };
    setDialogOpen(false);
    if (!dialogRef.current?.open) {
      const pending = pendingDismissRef.current;
      pendingDismissRef.current = null;
      if (pending) onDismiss(pending.mode, pending.version);
    }
  };

  return (
    <>
      {update ? (
        <div className="mx-3 mt-1.5 mb-0.5 shrink-0">
          <M3eCard
            variant="outlined"
            style={{
              display: "block",
              ["--m3e-card-container-color" as string]: "var(--md-sys-color-surface-container-high)",
              ["--m3e-card-outline-color" as string]: "var(--border-strong)",
              ["--m3e-card-shape" as string]: "18px",
            }}
          >
            <div className="flex items-center justify-between gap-2 px-3 py-2">
              <div className="flex items-center gap-2 min-w-0">
                <M3eBadge
                  size="medium"
                  style={{
                    ["--m3e-badge-container-color" as string]: "var(--md-sys-color-primary-container)",
                    ["--m3e-badge-color" as string]: "var(--md-sys-color-on-primary-container)",
                  }}
                >
                  v{update.version}
                </M3eBadge>
                <div className="flex flex-col min-w-0">
                  <span className="text-[11.5px] font-bold text-text truncate">Update ready</span>
                  <span className="text-[10px] text-text-muted truncate">
                    Current: v{appVersion || update.currentVersion}
                  </span>
                </div>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <M3eButton variant="tonal" size="extra-small" onClick={() => setDialogOpen(true)}>
                  Notes
                </M3eButton>
                <M3eButton variant="filled" size="extra-small" onClick={handleDownload}>
                  Get
                </M3eButton>
                <M3eIconButton
                  size="extra-small"
                  aria-label="Remind later"
                  title="Remind later (24h)"
                  onClick={() => onDismiss("snooze", update.version)}
                >
                  <i className="ri-close-line text-sm" />
                </M3eIconButton>
              </div>
            </div>
          </M3eCard>
        </div>
      ) : updateStatusText ? (
        <div className="mx-3 mt-1.5 mb-0.5 shrink-0">
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-2xl bg-surface-container-high border border-border text-[11px]">
            <span className="flex items-center gap-1.5 text-text font-medium truncate">
              <i
                className={
                  updateStatusText.toLowerCase().includes("fail") || updateStatusText.toLowerCase().includes("unavailable")
                    ? "ri-error-warning-line text-warning text-sm shrink-0"
                    : "ri-checkbox-circle-fill text-success text-sm shrink-0"
                }
              />
              <span className="truncate">{updateStatusText}</span>
            </span>
            {latestRelease && (
              <M3eButton variant="text" size="extra-small" onClick={() => setDialogOpen(true)}>
                Release notes
              </M3eButton>
            )}
          </div>
        </div>
      ) : null}

      <M3eDialog
        ref={dialogRef}
        open={dialogOpen && Boolean(activeRelease)}
        dismissible
        closeLabel="Close"
        onClosed={() => {
          setDialogOpen(false);
          if (pendingDismissRef.current) {
            const pending = pendingDismissRef.current;
            pendingDismissRef.current = null;
            onDismiss(pending.mode, pending.version);
          }
        }}
        style={{
          ["--m3e-dialog-max-width" as string]: "356px",
          ["--m3e-dialog-min-width" as string]: "296px",
          ["--m3e-dialog-max-height" as string]: "84vh",
          ["--m3e-dialog-container-color" as string]: "var(--md-sys-color-surface-container-high)",
          ["--m3e-dialog-color" as string]: "var(--md-sys-color-on-surface)",
          ["--m3e-dialog-header-color" as string]: "var(--md-sys-color-on-surface)",
          ["--m3e-dialog-content-color" as string]: "var(--md-sys-color-on-surface)",
          ["--m3e-dialog-scrim-color" as string]: "var(--md-sys-color-scrim)",
          ["--m3e-dialog-shape" as string]: "26px",
        }}
      >
        <div slot="header" className="flex items-center justify-between gap-2 w-full pr-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-7 h-7 rounded-xl bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
              <i className="ri-sparkling-2-fill text-sm" />
            </span>
            <div className="flex flex-col min-w-0">
              <span className="text-[14px] font-bold text-text truncate">
                {activeRelease ? `MeetMaxxing ${activeRelease.name}` : "Release Notes"}
              </span>
              {activeRelease && (
                <span className="text-[10.5px] font-medium text-text-muted">
                  {isNewUpdate
                    ? `v${appVersion || activeRelease.currentVersion} to v${activeRelease.version}`
                    : `Installed: v${appVersion || activeRelease.version}`}
                  {publishedDate ? ` · ${publishedDate}` : ""}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 text-left py-1">
          <div className="rounded-[18px] bg-surface-container border border-border p-3 max-h-[220px] overflow-y-auto custom-scrollbar">
            {dialogOpen && <MarkdownView className="changelog-markdown">
              {activeRelease?.body?.trim() ||
                (activeRelease
                  ? `Release v${activeRelease.version} includes stability and performance improvements.`
                  : "No changelog available.")}
            </MarkdownView>}
          </div>

          {downloadStarted && isNewUpdate && (
            <div className="rounded-[16px] bg-primary-container/50 border border-primary/30 px-3 py-2 text-[11px] text-on-primary-container leading-relaxed">
              <strong>Next step:</strong> Unzip the downloaded {isFxBrowser ? "Firefox" : "Chrome"} package and click{" "}
              <strong>Reload</strong> in{" "}
              <code className="px-1 py-0.5 rounded bg-surface-container text-primary font-mono text-[10px]">
                {isFxBrowser ? "about:debugging" : "chrome://extensions"}
              </code>
              .
            </div>
          )}

          <M3eDivider />

          {activeRelease && (
            <div className="flex items-center justify-between text-[10.5px] text-text-muted">
              <button
                type="button"
                onClick={() => onDownload(activeRelease.releaseUrl)}
                className="text-primary hover:underline inline-flex items-center gap-1 font-medium bg-transparent border-0 p-0 cursor-pointer"
              >
                Open releases page <i className="ri-external-link-line text-[11px]" />
              </button>
            </div>
          )}
        </div>

        <div slot="actions" className="flex items-center justify-end gap-1.5 flex-wrap w-full">
          {isNewUpdate && update ? (
            <>
              <M3eButton
                variant="text"
                size="small"
                onClick={() => handleDismissAfterClose("ignore")}
              >
                Ignore v{update.version}
              </M3eButton>
              <M3eButton
                variant="outlined"
                size="small"
                onClick={() => handleDismissAfterClose("snooze")}
              >
                Later
              </M3eButton>
              <M3eButton variant="filled" size="small" onClick={handleDownload}>
                Download {isFxBrowser ? "Firefox" : "Chrome"} .zip
              </M3eButton>
            </>
          ) : (
            <>
              <M3eButton variant="text" size="small" onClick={() => setDialogOpen(false)}>Close</M3eButton>
              {activeRelease && <M3eButton variant="filled" size="small" onClick={handleDownload}>
                Download {isFxBrowser ? "Firefox" : "Chromium"} .zip
              </M3eButton>}
            </>
          )}
        </div>
      </M3eDialog>
    </>
  );
}
