"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { User, Session } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import { useRouter } from "next/navigation";
import { BACKEND_URL } from "./api";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  session: null,
  loading: true,
  signOut: async () => {},
});

function isJwtExpiringSoon(token: string, skewMs = 45_000): boolean {
  try {
    const part = token.split(".")[1];
    if (!part) return false;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded));
    if (typeof payload.exp !== "number") return false;
    return payload.exp * 1000 - Date.now() < skewMs;
  } catch {
    return false;
  }
}

function broadcastSessionToExtension(nextSession: Session | null) {
  if (typeof window === "undefined" || !nextSession?.access_token) return;
  if (isJwtExpiringSoon(nextSession.access_token, 15_000)) return;
  try {
    window.postMessage(
      {
        type: "MEETMAXXING_AUTH_TOKEN",
        token: nextSession.access_token,
        refreshToken: nextSession.refresh_token,
        issuedAt: Date.now(),
      },
      window.location.origin
    );
  } catch {}
}

function broadcastSignOutToExtension() {
  if (typeof window === "undefined") return;
  try {
    window.postMessage({ type: "MEETMAXXING_SIGN_OUT" }, window.location.origin);
  } catch {}
}

function clearLocalMeetingCaches() {
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith("meetmaxxing_cached_meetings"))
      .forEach((k) => localStorage.removeItem(k));
  } catch {}
}

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const sessionRef = useRef<Session | null>(null);
  const router = useRouter();

  sessionRef.current = session;

  useEffect(() => {
    let mounted = true;
    const backendUrl = BACKEND_URL;

    // Non-blocking pre-warm ping to Render backend to eliminate cold-start wait
    try {
      fetch(`${backendUrl}/health`, { mode: "no-cors" }).catch(() => {});
    } catch {}

    // If the extension content script finishes injecting after React mounted, push the current session
    const onExtensionMessage = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      if (!event.data || typeof event.data !== "object") return;
      if (event.data.type === "MEETMAXXING_EXTENSION_READY" && sessionRef.current?.access_token) {
        broadcastSessionToExtension(sessionRef.current);
      }
    };
    window.addEventListener("message", onExtensionMessage);

    // Re-sync session when returning to a web tab so extension only receives fresh valid tokens
    const onVisibility = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const {
          data: { session: liveSession },
        } = await supabase.auth.getSession();
        if (liveSession?.access_token) {
          sessionRef.current = liveSession;
          broadcastSessionToExtension(liveSession);
        }
      } catch {}
    };
    document.addEventListener("visibilitychange", onVisibility);

    // Listen for auth state changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, newSession) => {
      if (!mounted) return;
      setSession(newSession);
      setUser(newSession?.user ?? null);
      sessionRef.current = newSession;
      setLoading(false);

      if (event === "SIGNED_OUT") {
        clearLocalMeetingCaches();
        broadcastSignOutToExtension();
        const publicRoutes = [
          "/login",
          "/signup",
          "/about",
          "/terms",
          "/privacy",
          "/extension-auth",
          "/reset-password",
        ];
        if (
          typeof window !== "undefined" &&
          !publicRoutes.some((p) => window.location.pathname.startsWith(p))
        ) {
          router.push("/login");
        }
      } else if (newSession?.access_token) {
        broadcastSessionToExtension(newSession);
        if (event === "SIGNED_IN") {
          const provisionOnce = async () => {
            try {
              const res = await fetch(`${backendUrl}/api/auth/provision`, {
                method: "POST",
                headers: { Authorization: `Bearer ${newSession.access_token}` },
              });
              if (!res.ok && res.status >= 500) {
                setTimeout(() => {
                  fetch(`${backendUrl}/api/auth/provision`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${newSession.access_token}` },
                  }).catch(() => {});
                }, 2500);
              }
            } catch {}
          };
          void provisionOnce();
        }
      }
    });

    // Fast initial check directly from local cache
    supabase.auth
      .getSession()
      .then(({ data: { session: initSession } }) => {
        if (!mounted) return;
        if (initSession) {
          setSession(initSession);
          setUser(initSession.user);
          sessionRef.current = initSession;
          broadcastSessionToExtension(initSession);
        }
        setLoading(false);
      })
      .catch(() => {
        if (mounted) setLoading(false);
      });

    return () => {
      mounted = false;
      window.removeEventListener("message", onExtensionMessage);
      document.removeEventListener("visibilitychange", onVisibility);
      subscription.unsubscribe();
    };
  }, [router]);

  const signOut = async () => {
    clearLocalMeetingCaches();
    broadcastSignOutToExtension();
    try {
      await supabase.auth.signOut();
    } catch (e) {
      console.error(e);
    }
    router.push("/login");
  };

  return (
    <AuthContext.Provider value={{ user, session, loading, signOut }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
