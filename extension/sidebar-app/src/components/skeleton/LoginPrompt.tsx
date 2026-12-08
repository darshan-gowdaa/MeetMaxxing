import { useState } from "react";
import {
  RiSparkling2Fill,
  RiArrowRightSLine,
  RiGoogleFill,
  RiMailLine,
  RiRefreshLine,
  RiKeyLine,
} from "@remixicon/react";
import { M3eButton } from "@m3e/react/button";
import { M3eCard } from "@m3e/react/card";
import { M3eLoading } from "../atoms/M3eLoading";

interface LoginPromptProps {
  onOpenUrl: (pathOrUrl: string) => void;
  onRefreshSession?: () => Promise<{ ok: boolean; state?: string }>;
  onManualToken?: (token: string) => Promise<{ ok: boolean; error?: string }>;
}

export function LoginPrompt({ onOpenUrl, onRefreshSession, onManualToken }: LoginPromptProps) {
  const [refreshing, setRefreshing] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [manualTokenInput, setManualTokenInput] = useState("");
  const [manualError, setManualError] = useState("");

  const handleRefreshCheck = async () => {
    if (!onRefreshSession || refreshing) return;
    setRefreshing(true);
    setStatusMsg("");
    try {
      const res = await onRefreshSession();
      if (!res?.ok) {
        setStatusMsg("No active session found yet. Sign in below.");
      }
    } catch {
      setStatusMsg("Could not refresh session.");
    } finally {
      setRefreshing(false);
    }
  };

  const handleManualConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onManualToken) return;
    setManualError("");
    const res = await onManualToken(manualTokenInput);
    if (!res.ok) {
      setManualError(res.error || "Invalid token.");
    } else {
      setManualTokenInput("");
    }
  };

  return (
    <div className="h-full w-full overflow-y-auto custom-scrollbar">
      <div className="min-h-full flex flex-col justify-center items-center px-5 py-6 text-center bg-surface text-text rounded-[28px] border border-border">
        <div className="relative z-10 w-full max-w-[270px] mx-auto flex flex-col items-center">
          <div className="flex items-center justify-center gap-2 mb-5">
            <span className="w-9 h-9 rounded-2xl bg-primary-container text-on-primary-container flex items-center justify-center shadow-xs">
              <RiSparkling2Fill className="w-5 h-5" />
            </span>
            <span className="font-bold text-xl text-primary tracking-tight">MeetMaxxing</span>
          </div>

          <h2 className="text-lg font-bold mb-1.5 text-text">Welcome</h2>
          <p className="text-xs text-text-muted mb-5 leading-relaxed">
            Sign in to activate your AI meeting copilot. Any signed-in web tab connects automatically.
          </p>

          <div className="w-full flex flex-col gap-2.5">
            <M3eButton
              variant="filled"
              size="medium"
              style={{ width: "100%" }}
              onClick={() => onOpenUrl("/extension-auth")}
            >
              <RiGoogleFill slot="icon" className="w-4 h-4" />
              Continue with Google
              <RiArrowRightSLine slot="trailing-icon" className="w-4 h-4 opacity-80" />
            </M3eButton>

            <M3eButton
              variant="tonal"
              size="medium"
              style={{ width: "100%" }}
              onClick={() => onOpenUrl("/login?next=/extension-auth")}
            >
              <RiMailLine slot="icon" className="w-4 h-4" />
              Sign in with Email
              <RiArrowRightSLine slot="trailing-icon" className="w-4 h-4 opacity-80" />
            </M3eButton>
          </div>

          <div className="mt-4 flex items-center justify-center gap-1.5 text-[11px] text-text-muted">
            <span>New to MeetMaxxing?</span>
            <button
              type="button"
              onClick={() => onOpenUrl("/signup?next=/extension-auth")}
              className="text-primary font-semibold hover:underline bg-transparent border-0 p-0 cursor-pointer"
            >
              Create account
            </button>
          </div>

          {statusMsg && (
            <p className="mt-3 text-[11px] text-text-muted bg-surface-container-high border border-border rounded-xl px-3 py-1.5 w-full">
              {statusMsg}
            </p>
          )}

          <div className="mt-4 pt-3 border-t border-border/60 w-full flex items-center justify-center gap-2 flex-wrap">
            {onRefreshSession && (
              <M3eButton
                variant="text"
                size="extra-small"
                disabled={refreshing}
                onClick={handleRefreshCheck}
              >
                {refreshing ? (
                  <M3eLoading slot="icon" size="xs" />
                ) : (
                  <RiRefreshLine slot="icon" className="w-3.5 h-3.5" />
                )}
                {refreshing ? "Checking..." : "Refresh session"}
              </M3eButton>
            )}
            {onManualToken && (
              <M3eButton
                variant="text"
                size="extra-small"
                onClick={() => setShowManual((v) => !v)}
              >
                <RiKeyLine slot="icon" className="w-3.5 h-3.5" />
                {showManual ? "Hide token input" : "Paste token manually"}
              </M3eButton>
            )}
          </div>

          {showManual && onManualToken && (
            <M3eCard
              variant="outlined"
              className="mt-2.5 w-full text-left"
              style={{
                display: "block",
                ["--m3e-card-container-color" as string]: "var(--surface-container-low)",
                ["--m3e-card-shape" as string]: "18px",
              }}
            >
              <form onSubmit={handleManualConnect} className="p-3 flex flex-col gap-2">
                <label htmlFor="manual-token-input" className="text-[11px] font-semibold text-text">
                  Access Token
                </label>
                <input
                  id="manual-token-input"
                  type="password"
                  value={manualTokenInput}
                  onChange={(e) => {
                    setManualTokenInput(e.target.value);
                    setManualError("");
                  }}
                  placeholder="eyJ..."
                  className="w-full bg-surface-container-high border border-border rounded-xl px-2.5 py-2 text-xs text-text font-mono outline-none focus:border-primary"
                />
                {manualError && <p className="text-[10.5px] text-risk font-medium">{manualError}</p>}
                <M3eButton
                  type="submit"
                  variant="filled"
                  size="small"
                  disabled={!manualTokenInput.trim()}
                >
                  Connect
                </M3eButton>
              </form>
            </M3eCard>
          )}
        </div>
      </div>
    </div>
  );
}
