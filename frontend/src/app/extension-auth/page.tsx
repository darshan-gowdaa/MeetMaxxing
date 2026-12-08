/* eslint-disable */
"use client";

import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import {
  RiCheckLine,
  RiChromeFill,
  RiGoogleFill,
  RiFileCopyLine,
  RiErrorWarningLine,
} from "@remixicon/react";
import { Md3LoadingIndicator } from "@/components/atoms/Md3Loading";
import { supabase } from "@/lib/supabase";
import { BACKEND_URL } from "@/lib/api";

import { toUserError } from "@/lib/errors";

import Link from "next/link";

type ConnectState = "connecting" | "connected" | "timeout";

function isTokenExpiringSoon(token: string): boolean {
  try {
    const part = token.split(".")[1];
    if (!part) return false;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded));
    if (typeof payload.exp !== "number") return false;
    return payload.exp * 1000 - Date.now() < 60_000;
  } catch {
    return false;
  }
}

// Shared background wrapper (uses flex-1 so it fits below Topbar without double viewport scroll)
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <div className="flex-1 bg-bg flex items-center justify-center p-4 relative overflow-hidden">
    <div
      className="absolute top-[-20%] left-[-10%] w-[50%] h-[50%] rounded-full blur-[100px] pointer-events-none"
      style={{ background: "radial-gradient(circle, var(--primary-glow) 0%, transparent 70%)" }}
    />
    <div
      className="absolute bottom-[-20%] right-[-10%] w-[50%] h-[50%] rounded-full blur-[100px] pointer-events-none"
      style={{ background: "radial-gradient(circle, var(--grad-tertiary) 0%, transparent 70%)" }}
    />
    <div className="bg-surface-container border border-border rounded-[32px] p-8 md:p-12 shadow-xl hover:shadow-primary/5 transition-all duration-300 max-w-md w-full text-center relative z-10">
      <div className="w-20 h-20 bg-primary-container text-primary rounded-[24px] flex items-center justify-center mx-auto mb-8">
        <RiChromeFill className="w-10 h-10" />
      </div>
      <h1 className="text-3xl md:text-4xl font-extrabold text-text tracking-tight mb-3">
        Connect Extension
      </h1>
      {children}
    </div>
  </div>
);

export default function ExtensionAuthPage() {
  const { session, loading } = useAuth();
  const [connectState, setConnectState] = useState<ConnectState>("connecting");
  const [copied, setCopied] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [authError, setAuthError] = useState("");
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const accessTokenRef = useRef<string>("");
  const refreshTokenRef = useRef<string>("");
  accessTokenRef.current = session?.access_token || "";
  refreshTokenRef.current = session?.refresh_token || "";

  useEffect(() => {
    if (!session?.access_token) return;
    let active = true;
    let provisionTimer: ReturnType<typeof setTimeout> | null = null;

    const sendToken = (token: string, refreshToken?: string | null) => {
      if (!token) return;
      window.postMessage(
        { type: "MEETMAXXING_AUTH_TOKEN", token, refreshToken: refreshToken || "" },
        window.location.origin
      );
    };

    const syncSession = async () => {
      let token = session.access_token;
      let refresh = session.refresh_token;
      if (isTokenExpiringSoon(token)) {
        try {
          const { data } = await supabase.auth.refreshSession();
          if (data?.session?.access_token) {
            token = data.session.access_token;
            refresh = data.session.refresh_token;
            accessTokenRef.current = token;
            refreshTokenRef.current = refresh || "";
          }
        } catch {}
      }
      if (!active) return;

      fetch(`${BACKEND_URL}/api/auth/provision`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }).then((res) => {
        if (res.status >= 500 && active) {
          provisionTimer = setTimeout(() => {
            if (!active) return;
            fetch(`${BACKEND_URL}/api/auth/provision`, {
              method: "POST",
              headers: { Authorization: `Bearer ${token}` },
            }).catch(() => {});
          }, 3000);
        }
      }).catch(() => {});

      sendToken(token, refresh);
    };

    syncSession();

    const handleMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      if (e.source !== window || !e.data || typeof e.data !== "object") return;
      if (e.data.type === "MEETMAXXING_AUTH_SUCCESS") {
        if (retryTimerRef.current) {
          clearTimeout(retryTimerRef.current);
          retryTimerRef.current = null;
        }
        setConnectState("connected");
      } else if (e.data.type === "MEETMAXXING_EXTENSION_READY" && accessTokenRef.current) {
        sendToken(accessTokenRef.current, refreshTokenRef.current);
      }
    };
    window.addEventListener("message", handleMessage);

    retryTimerRef.current = setTimeout(() => {
      setConnectState((prev) => (prev === "connecting" ? "timeout" : prev));
    }, 6000);

    return () => {
      active = false;
      window.removeEventListener("message", handleMessage);
      if (provisionTimer) clearTimeout(provisionTimer);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [session?.access_token, session?.refresh_token]);

  const handleCopy = async () => {
    const token = accessTokenRef.current || session?.access_token;
    if (!token) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(token);
      } else {
        throw new Error("Clipboard API unavailable");
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = token;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (ok) {
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }
      } catch {}
    }
  };

  const handleGoogleSignIn = async () => {
    if (googleLoading) return;
    setGoogleLoading(true);
    setAuthError("");
    try {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: `${window.location.origin}/auth/callback?next=/extension-auth`,
        },
      });
      if (error) {
        setAuthError(toUserError(error.message, "Could not sign in with Google right now."));
        setGoogleLoading(false);
      }
    } catch (err: unknown) {
      setAuthError(toUserError(err, "Could not sign in with Google right now."));
      setGoogleLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex-1 bg-bg flex items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-text-muted">
          <Md3LoadingIndicator size="md" />
          <span className="text-sm font-bold tracking-widest uppercase">Loading</span>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <Wrapper>
        <p className="text-text-muted mb-8 text-sm md:text-base font-medium">
          Sign in to connect the MeetMaxxing extension to your account.
        </p>
        {authError && (
          <div className="mb-4 rounded-2xl bg-risk-container/40 border border-risk/30 px-4 py-2.5 text-xs font-medium text-risk">
            {authError}
          </div>
        )}
        <button
          type="button"
          onClick={handleGoogleSignIn}
          disabled={googleLoading}
          className="w-full h-12 md:h-14 bg-surface2 text-text font-bold rounded-full border border-border flex items-center justify-center gap-3 hover:-translate-y-0.5 hover:shadow-md active:scale-[0.97] transition-all mb-4 disabled:opacity-60 cursor-pointer"
        >
          {googleLoading ? (
            <Md3LoadingIndicator size="sm" />
          ) : (
            <RiGoogleFill className="w-5 h-5 md:w-6 md:h-6 text-[#ea4335]" />
          )}
          {googleLoading ? "Redirecting to Google…" : "Continue with Google"}
        </button>
        <Link
          href="/login?next=/extension-auth"
          className="flex w-full h-12 md:h-14 border border-border bg-surface-container-high text-text font-bold rounded-full items-center justify-center hover:-translate-y-0.5 hover:shadow-md active:scale-[0.97] transition-all text-sm md:text-base"
        >
          Sign in with Email
        </Link>
      </Wrapper>
    );
  }

  if (connectState === "connected") {
    return (
      <Wrapper>
        <div className="mt-4 space-y-4">
          <div className="w-16 h-16 bg-success-container rounded-[20px] flex items-center justify-center mx-auto animate-fade-scale">
            <RiCheckLine className="w-8 h-8 text-on-success-container" />
          </div>
          <p className="text-success font-extrabold text-lg">Connected</p>
          <p className="text-text-muted text-sm md:text-base font-medium">
            Your extension is now synced. Return to Google Meet or close this tab.
          </p>
        </div>
      </Wrapper>
    );
  }

  if (connectState === "timeout") {
    return (
      <Wrapper>
        <div className="mt-4 space-y-5">
          <div className="flex items-center gap-2 justify-center text-warning font-bold text-sm md:text-base">
            <RiErrorWarningLine className="w-5 h-5 shrink-0" />
            <span>Extension not detected. Make sure it&apos;s installed and enabled.</span>
          </div>
          <p className="text-text-muted text-xs md:text-sm font-medium">
            Copy this token and open <strong>Paste token manually</strong> inside the extension&apos;s sign-in screen.
          </p>
          <div className="bg-surface2 border border-border rounded-2xl p-4 text-left">
            <p className="text-text-muted font-mono text-xs break-all line-clamp-2">
              {session.access_token ? `${session.access_token.slice(0, 12)}••••••••••••••••` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={handleCopy}
            className="w-full h-12 md:h-14 bg-primary text-on-primary font-bold rounded-full flex items-center justify-center gap-2 hover:-translate-y-0.5 hover:shadow-lg active:scale-[0.97] transition-all cursor-pointer"
          >
            {copied ? <RiCheckLine className="w-5 h-5" /> : <RiFileCopyLine className="w-5 h-5" />}
            {copied ? "Copied" : "Copy Token"}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!accessTokenRef.current) return;
              if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
              setConnectState("connecting");
              window.postMessage(
                {
                  type: "MEETMAXXING_AUTH_TOKEN",
                  token: accessTokenRef.current,
                  refreshToken: refreshTokenRef.current,
                },
                window.location.origin
              );
              retryTimerRef.current = setTimeout(
                () => setConnectState((p) => (p === "connecting" ? "timeout" : p)),
                6000
              );
            }}
            className="text-text-variant text-xs md:text-sm font-bold hover:text-text transition-colors active:scale-[0.97] cursor-pointer"
          >
            Retry auto-connect
          </button>
        </div>
      </Wrapper>
    );
  }

  return (
    <Wrapper>
      <div className="mt-6 space-y-6">
        <div className="flex flex-col items-center gap-4 text-text-muted">
          <Md3LoadingIndicator size="md" />
          <p className="text-sm md:text-base font-bold text-text-muted">Connecting to extension…</p>
        </div>
        <p className="text-text-variant text-xs font-medium max-w-xs mx-auto">
          Syncing your account session. Keep the extension enabled in this browser.
        </p>
      </div>
    </Wrapper>
  );
}
