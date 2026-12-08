export const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "https://meetmaxxing-api.onrender.com";

import { supabase } from "./supabase";
import { toUserError } from "./errors";
import type { Meeting } from "@/types";

let refreshInFlight: Promise<string> | null = null;

function isJwtExpiredOrExpiring(token: string, skewMs = 45_000): boolean {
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

export async function refreshAccessToken(): Promise<string> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const { data } = await supabase.auth.refreshSession();
      return data?.session?.access_token ?? "";
    } catch {
      return "";
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export async function getToken(providedToken?: string): Promise<string> {
  if (providedToken && !isJwtExpiredOrExpiring(providedToken, 15_000)) {
    return providedToken;
  }
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const cached = session?.access_token ?? "";
    if (cached && !isJwtExpiredOrExpiring(cached, 30_000)) {
      return cached;
    }
    if (session?.refresh_token) {
      const fresh = await refreshAccessToken();
      if (fresh) return fresh;
    }
    return cached || providedToken || "";
  } catch {
    return providedToken || "";
  }
}

/** Unified authenticated fetch that injects Bearer token and refreshes once cleanly on 401. */
export async function authFetch(
  endpoint: string,
  options: RequestInit = {},
  providedToken?: string
): Promise<Response> {
  const token = await getToken(providedToken);
  const url = endpoint.startsWith("http")
    ? endpoint
    : `${BACKEND_URL}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;

  const doCall = (tk: string) => {
    const headers = new Headers(options.headers || {});
    if (tk) headers.set("Authorization", `Bearer ${tk}`);
    return fetch(url, { ...options, headers });
  };

  let res = await doCall(token);
  if (res.status === 401 && !options.signal?.aborted) {
    const refreshed = await refreshAccessToken();
    if (refreshed && refreshed !== token) {
      res = await doCall(refreshed);
    }
  }
  return res;
}

function safeParse(text: string, fallback: unknown = null) {
 if (!text || !text.trim()) return fallback;
 try {
 return JSON.parse(text);
 } catch (e) {
 console.error("JSON parse error for text:", text, e);
 return fallback;
 }
}

/** Extract a human-readable message from a failed backend response without raw JSON or dev jargon. */
async function apiError(res: Response, fallback: string): Promise<HttpError> {
  let detail = fallback;
  try {
    const body = await res.text();
    const parsed = safeParse(body, null) as { detail?: unknown; error?: unknown; msg?: unknown } | null;
    const rawDetail =
      typeof parsed?.detail === "string"
        ? parsed.detail
        : typeof parsed?.error === "string"
        ? parsed.error
        : typeof parsed?.msg === "string"
        ? parsed.msg
        : "";
    detail = toUserError({ status: res.status, message: rawDetail }, fallback);
  } catch {
    detail = toUserError({ status: res.status }, fallback);
  }
  return new HttpError(res.status, detail);
}

/** Render free tier sleeps; boot returns 502/503/504 until the app is up. */
export function isColdStartStatus(status: number): boolean {
 return status === 502 || status === 503 || status === 504;
}

export class HttpError extends Error {
 status: number;
 constructor(status: number, message: string) {
   super(message);
   this.status = status;
 }
}

/** True when the error is a Render cold-start (or a network failure/timeout). */
export function isColdStartError(err: unknown): boolean {
 if (err instanceof HttpError) return isColdStartStatus(err.status);
 const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
 return /failed to fetch|load failed|networkerror|timeout|econnrefused|503|504|502/.test(msg);
}

export type MeetingsApiResponse = Meeting[] | { meetings?: Meeting[] } | null;

let activeMeetingsPromise: Promise<MeetingsApiResponse> | null = null;
let activeMeetingsToken: string | undefined;
let activeMeetingsReqId: symbol | null = null;

export async function fetchMeetings(
  token?: string,
  signal?: AbortSignal
): Promise<MeetingsApiResponse> {
  if (signal) {
    const authToken = await getToken(token);
    if (!authToken) return [];
    const res = await authFetch("/dashboard/meetings", { cache: "no-store", signal }, authToken);
    if (!res.ok) throw await apiError(res, "Couldn't load your meetings right now.");
    const text = await res.text();
    return safeParse(text, []);
  }

  if (activeMeetingsPromise && activeMeetingsToken === token) return activeMeetingsPromise;

  const reqId = Symbol("fetchMeetings");
  activeMeetingsToken = token;
  activeMeetingsReqId = reqId;
  const p = (async () => {
    try {
      const authToken = await getToken(token);
      if (!authToken) return [];
      const res = await authFetch("/dashboard/meetings", { cache: "no-store" }, authToken);
      if (!res.ok) throw await apiError(res, "Couldn't load your meetings right now.");
      const text = await res.text();
      return safeParse(text, []);
    } finally {
      if (activeMeetingsReqId === reqId) {
        activeMeetingsPromise = null;
        activeMeetingsToken = undefined;
        activeMeetingsReqId = null;
      }
    }
  })();

  activeMeetingsPromise = p;
  return p;
}

export async function fetchMeeting(
  id: string,
  token?: string,
  signal?: AbortSignal
) {
  const res = await authFetch(`/dashboard/meetings/${id}`, { cache: "no-store", signal }, token);
  if (!res.ok) {
    if (isColdStartStatus(res.status)) {
      throw new HttpError(res.status, "The service is waking up. Retrying in a few seconds.");
    }
    throw await apiError(res, "Couldn't load this meeting right now.");
  }
  const text = await res.text();
  return safeParse(text, null);
}

export async function queryMemory(
  question: string,
  filters?: Record<string, string>,
  token?: string,
  signal?: AbortSignal
) {
  const res = await authFetch(
    "/memory/query",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, ...(filters || {}) }),
      cache: "no-store",
      signal,
    },
    token
  );
  if (!res.ok) throw await apiError(res, "Couldn't search your meetings right now.");
  const text = await res.text();
  return safeParse(text);
}

export async function updateActionItem(
  id: string,
  updates: Record<string, string>,
  token?: string
) {
  const res = await authFetch(
    `/dashboard/action-items/${id}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    },
    token
  );
  if (!res.ok) throw await apiError(res, "Couldn't update that action item.");
  const text = await res.text();
  return safeParse(text);
}

export async function deleteMeeting(id: string, token?: string) {
  const res = await authFetch(`/dashboard/meetings/${id}`, { method: "DELETE" }, token);
  if (!res.ok) throw await apiError(res, "Couldn't delete that meeting.");
  return true;
}

export async function updateMeeting(
  id: string,
  updates: Record<string, string>,
  token?: string
) {
  const res = await authFetch(
    `/dashboard/meetings/${id}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updates),
    },
    token
  );
  if (!res.ok) throw await apiError(res, "Couldn't update this meeting.");
  const text = await res.text();
  return safeParse(text);
}

export interface SuggestMeetingTitleContext {
  summary?: string;
  current_title?: string;
  meet_code?: string;
  decisions?: unknown[];
}

export async function suggestMeetingTitle(
  id: string,
  meetingContext?: SuggestMeetingTitleContext | string,
  token?: string
): Promise<{ suggested_title: string; alternatives?: string[] }> {
  let ctx: SuggestMeetingTitleContext | undefined;
  let authTokenParam = token;
  if (typeof meetingContext === "string") {
    authTokenParam = meetingContext;
    ctx = undefined;
  } else {
    ctx = meetingContext;
  }

  const generateFallback = () => {
    let fallbackTitle = "";
    const summary = (ctx?.summary || "").trim();
    const currentTitle = (ctx?.current_title || "").trim();
    const meetCode = (ctx?.meet_code || "").trim();

    if (summary) {
      const firstSent = summary.split(".")[0].trim();
      fallbackTitle = firstSent.length > 50 ? firstSent.slice(0, 47) + "..." : firstSent;
    } else if (currentTitle && currentTitle !== "Untitled Meeting") {
      fallbackTitle = currentTitle;
    } else if (meetCode) {
      const clean = meetCode.replace("https://meet.google.com/", "").replace(/^\/+|\/+$/g, "");
      fallbackTitle = clean ? `Sync: ${clean}` : "Team Discussion & Sync";
    } else {
      fallbackTitle = "Team Discussion & Sync";
    }

    const alternatives = [fallbackTitle];
    if (summary && fallbackTitle !== "Team Discussion & Sync") {
      alternatives.push("Strategic Sync & Action Items", "Project Review");
    } else {
      alternatives.push("Weekly Standup", "Technical Sync");
    }

    return {
      suggested_title: fallbackTitle,
      alternatives: alternatives.slice(0, 3),
    };
  };

  try {
    const authToken = await getToken(authTokenParam);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (authToken) {
      headers["Authorization"] = `Bearer ${authToken}`;
    }

    const body = JSON.stringify(ctx || {});
    const endpoints = [
      `${BACKEND_URL}/dashboard/meetings/${id}/suggest-title`,
      `${BACKEND_URL}/api/dashboard/meetings/${id}/suggest-title`,
    ];

    for (const url of endpoints) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers,
          body,
        });

        if (res.ok) {
          const text = await res.text();
          const parsed = safeParse(text, null) as {
            suggested_title?: string;
            alternatives?: string[];
          } | null;
          if (parsed && parsed.suggested_title) {
            return {
              suggested_title: parsed.suggested_title,
              alternatives: parsed.alternatives || [parsed.suggested_title],
            };
          }
        }
      } catch {
        // try next endpoint
      }
    }

    return generateFallback();
  } catch {
    return generateFallback();
  }
}

export async function endMeeting(id: string) {
  const res = await authFetch(`/meeting/${id}/end`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw await apiError(res, "Couldn't end this meeting right now.");
  const text = await res.text();
  return safeParse(text);
}

export async function reprocessMeeting(id: string) {
  const res = await authFetch(`/meeting/${id}/reprocess`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw await apiError(res, "Couldn't refresh the summary right now.");
  const text = await res.text();
  return safeParse(text);
}
export async function getAuthToken() {
  return getToken();
}

export async function scheduleFollowUp(meetingId: string, payload: Record<string, unknown>) {
  const res = await authFetch(`/meeting/${meetingId}/schedule_followup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await apiError(res, "Couldn't schedule the follow-up meeting.");
  const text = await res.text();
  return safeParse(text);
}

