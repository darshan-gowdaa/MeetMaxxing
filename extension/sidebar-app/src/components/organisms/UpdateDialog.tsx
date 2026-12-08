import { useState, useEffect, useRef } from "react";
import { M3eBadge } from "@m3e/react/badge";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eDialog } from "@m3e/react/dialog";
import { M3eDivider } from "@m3e/react/divider";
import { M3eIconButton } from "@m3e/react/icon-button";
import type { ReleaseUpdateInfo } from "../../types";
import { MarkdownView } from "../atoms/MarkdownView";

interface UpdatePromptProps {
  update: ReleaseUpdateInfo | null;
  appVersion: string;
  isFxBrowser: boolean;
  isInMeeting: boolean;
  onDownload: (url: string) => void;
  onDismiss: (mode: "snooze" | "ignore", version?: string) => void;
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
}

export function UpdatePrompt({
  update,
  appVersion,
  isFxBrowser,
  isInMeeting,
  onDownload,
  onDismiss,
  dialogOpen,
  setDialogOpen,
}: UpdatePromptProps) {
  const [downloadStarted, setDownloadStarted] = useState(false);
  const autoOpenedVersionRef = useRef<string>("");

  useEffect(() => {
    setDownloadStarted(false);
    if (update?.version && !isInMeeting && autoOpenedVersionRef.current !== update.version) {
      autoOpenedVersionRef.current = update.version;
      setDialogOpen(true);
    }
  }, [update?.version, isInMeeting, setDialogOpen]);

  if (!update) return null;

  const publishedDate = update.publishedAt
    ? new Date(update.publishedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })
    : "";

  const handleDownload = () => {
    setDownloadStarted(true);
    onDownload(update.downloadUrl || update.releaseUrl);
  };

  return (
    <>
      <div className="mx-3 mt-1.5 mb-0.5 shrink-0">
        <M3eCard
          variant="outlined"
          style={{
            display: "block",
            ["--m3e-card-container-color" as string]: "var(--surface-container-high)",
            ["--m3e-card-outline-color" as string]: "var(--border-strong)",
            ["--m3e-card-shape" as string]: "20px",
          }}
        >
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <M3eBadge size="medium" style={{ ["--m3e-badge-container-color" as string]: "var(--primary-container)", ["--m3e-badge-color" as string]: "var(--on-primary-container)" }}>
                v{update.version}
              </M3eBadge>
              <div className="flex flex-col min-w-0">
                <span className="text-[11.5px] font-bold text-text truncate">Update ready</span>
                <span className="text-[10px] text-text-muted truncate">Current: v{appVersion || update.currentVersion}</span>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <M3eButton variant="tonal" size="extra-small" onClick={() => setDialogOpen(true)}>
                Changelog
              </M3eButton>
              <M3eButton variant="filled" size="extra-small" onClick={handleDownload}>
                Download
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

      <M3eDialog
        open={dialogOpen}
        dismissible
        close-label="Close"
        onClosed={() => setDialogOpen(false)}
        style={{
          ["--m3e-dialog-max-width" as string]: "356px",
          ["--m3e-dialog-min-width" as string]: "300px",
          ["--m3e-dialog-max-height" as string]: "84vh",
          ["--m3e-dialog-container-color" as string]: "#1d2026",
          ["--m3e-dialog-color" as string]: "var(--text)",
          ["--m3e-dialog-header-color" as string]: "var(--text)",
          ["--m3e-dialog-content-color" as string]: "var(--text)",
          ["--m3e-dialog-scrim-color" as string]: "#000000",
          ["--m3e-dialog-shape" as string]: "26px",
        }}
      >
        <div slot="header" className="flex items-center justify-between gap-2 w-full pr-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="w-7 h-7 rounded-xl bg-primary-container text-on-primary-container flex items-center justify-center shrink-0">
              <i className="ri-sparkling-2-fill text-sm" />
            </span>
            <div className="flex flex-col min-w-0">
              <span className="text-[14px] font-bold text-text truncate">MeetMaxxing {update.name}</span>
              <span className="text-[10.5px] font-medium text-text-muted">
                v{appVersion || update.currentVersion} to v{update.version}
                {publishedDate ? ` · ${publishedDate}` : ""}
              </span>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 text-left py-1">
          <div className="rounded-[18px] bg-surface-container-high border border-border p-3 max-h-[230px] overflow-y-auto custom-scrollbar">
            <MarkdownView className="changelog-markdown">
              {update.body?.trim() || `Release v${update.version} includes stability and performance improvements.`}
            </MarkdownView>
          </div>

          {downloadStarted && (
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

          <div className="flex items-center justify-between text-[10.5px] text-text-muted">
            <button
              type="button"
              onClick={() => onDownload(update.releaseUrl)}
              className="text-primary hover:underline inline-flex items-center gap-1 font-medium bg-transparent border-0 p-0"
            >
              View full GitHub release <i className="ri-external-link-line text-[11px]" />
            </button>
          </div>
        </div>

        <div slot="actions" className="flex items-center justify-end gap-1.5 flex-wrap w-full">
          <M3eButton
            variant="text"
            size="small"
            onClick={() => {
              setDialogOpen(false);
              onDismiss("ignore", update.version);
            }}
          >
            Ignore v{update.version}
          </M3eButton>
          <M3eButton
            variant="outlined"
            size="small"
            onClick={() => {
              setDialogOpen(false);
              onDismiss("snooze", update.version);
            }}
          >
            Later
          </M3eButton>
          <M3eButton variant="filled" size="small" onClick={handleDownload}>
            Download {isFxBrowser ? "Firefox" : "Chrome"} .zip
          </M3eButton>
        </div>
      </M3eDialog>
    </>
  );
}
