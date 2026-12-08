export const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "https://meetmaxxing-api.onrender.com";

import { supabase } from "./supabase";
import type { Meeting } from "@/types";

export async function getToken(providedToken?: string): Promise<string> {
  if (providedToken) return providedToken;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    return session?.access_token ?? "";
  } catch {
    return "";
  }
}

/** Unified authenticated fetch that automatically injects Supabase Bearer token */
export async function authFetch(
  endpoint: string,
  options: RequestInit = {},
  providedToken?: string
): Promise<Response> {
  const token = await getToken(providedToken);
  const headers = new Headers(options.headers || {});
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  const url = endpoint.startsWith("http")
    ? endpoint
    : `${BACKEND_URL}${endpoint.startsWith("/") ? "" : "/"}${endpoint}`;
  return fetch(url, { ...options, headers });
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

/** Extract a human-readable message from a failed backend response. */
async function apiError(res: Response, fallback: string): Promise<Error> {
 let detail = fallback;
 try {
   const body = await res.text();
   const parsed = safeParse(body, null) as { detail?: string; error?: string; msg?: string } | null;
   detail = parsed?.detail || parsed?.error || parsed?.msg || fallback;
 } catch {
   // keep fallback
 }
 return new Error(detail);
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

export async function fetchMeetings(token?: string): Promise<MeetingsApiResponse> {
  if (activeMeetingsPromise && activeMeetingsToken === token) return activeMeetingsPromise;

  const reqId = Symbol("fetchMeetings");
  activeMeetingsToken = token;
  activeMeetingsReqId = reqId;
  const p = (async () => {
    try {
      const authToken = await getToken(token);
      if (!authToken) return [];
      const res = await fetch(`${BACKEND_URL}/dashboard/meetings`, {
        headers: { Authorization: `Bearer ${authToken}` },
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Failed to fetch meetings");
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

export async function fetchMeeting(id: string, token?: string) {
 const authToken = await getToken(token);
 const res = await fetch(`${BACKEND_URL}/dashboard/meetings/${id}`, {
 headers: { Authorization: `Bearer ${authToken}` },
 cache:"no-store",
 });
 if (!res.ok) {
   if (isColdStartStatus(res.status)) throw new HttpError(res.status, "Backend is starting up");
   throw await apiError(res, "Failed to fetch meeting");
 }
 const text = await res.text();
 return safeParse(text, null);
}

export async function queryMemory(question: string, filters?: Record<string, string>, token?: string) {
 const authToken = await getToken(token);
 const res = await fetch(`${BACKEND_URL}/memory/query`, {
 method:"POST",
 headers: {
 Authorization: `Bearer ${authToken}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify({ question, ...(filters || {}) }),
 cache:"no-store",
 });
 if (!res.ok) throw new Error("Memory query failed");
 const text = await res.text();
 return safeParse(text);
}

export async function updateActionItem(id: string, updates: Record<string, string>, token?: string) {
 const authToken = await getToken(token);
 const res = await fetch(`${BACKEND_URL}/dashboard/action-items/${id}`, {
 method:"PATCH",
 headers: {
 Authorization: `Bearer ${authToken}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify(updates),
 });
 if (!res.ok) throw await apiError(res, `Failed to update action item: ${res.status}`);
 const text = await res.text();
 return safeParse(text);
}

export async function deleteMeeting(id: string, token?: string) {
 const authToken = await getToken(token);
 const res = await fetch(`${BACKEND_URL}/dashboard/meetings/${id}`, {
 method:"DELETE",
 headers: { Authorization: `Bearer ${authToken}` },
 });
 if (!res.ok) throw new Error("Failed to delete meeting");
 return true;
}

export async function updateMeeting(id: string, updates: Record<string, string>, token?: string) {
 const authToken = await getToken(token);
 const res = await fetch(`${BACKEND_URL}/dashboard/meetings/${id}`, {
 method:"PATCH",
 headers: {
 Authorization: `Bearer ${authToken}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify(updates),
 });
 if (!res.ok) throw new Error("Failed to update meeting");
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
 const token = await getToken();
 const res = await fetch(`${BACKEND_URL}/meeting/${id}/end`, {
 method:"POST",
 headers: {
 Authorization: `Bearer ${token}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify({}),
 });
 if (!res.ok) throw new Error("Failed to end meeting");
 const text = await res.text();
 return safeParse(text);
}

export async function reprocessMeeting(id: string) {
 const token = await getToken();
 const res = await fetch(`${BACKEND_URL}/meeting/${id}/reprocess`, {
 method:"POST",
 headers: {
 Authorization: `Bearer ${token}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify({}),
 });
 if (!res.ok) throw new Error("Failed to reprocess meeting");
 const text = await res.text();
 return safeParse(text);
}
export async function getAuthToken() { return getToken(); }

export async function scheduleFollowUp(meetingId: string, payload: Record<string, unknown>) {
 const token = await getToken();
 const res = await fetch(`${BACKEND_URL}/meeting/${meetingId}/schedule_followup`, {
 method:"POST",
 headers: {
 Authorization: `Bearer ${token}`,
"Content-Type":"application/json",
 },
 body: JSON.stringify(payload),
 });
 if (!res.ok) throw await apiError(res, "Failed to schedule follow-up");
 const text = await res.text();
 return safeParse(text);
}

