/**
 * MeetMaxxing Background Script — Chrome + Firefox
 * Depends on: config.js (loaded first), compat.js (loaded second)
 * `ext` and `MEETMAXXING_CONFIG` are globals from those files.
 */
"use strict";

if (typeof importScripts === 'function' && typeof MEETMAXXING_CONFIG === 'undefined') {
  importScripts('config.js', 'compat.js');
}

let ws = null;
let wsMeetingId = null;
let activeMeetingId = null;
let activeMeetTabId = null;
let activeMeetCode = "";
let activeMeetingMaxParticipants = 1;
let lifecycleLock = Promise.resolve();
let startInFlightPromise = null;
const pendingTranscriptSends = new Set();

function withLifecycleLock(fn) {
  const run = lifecycleLock.then(fn, fn);
  lifecycleLock = run.catch(() => {});
  return run;
}

function closeActiveWebSocket() {
  const old = ws;
  ws = null;
  wsMeetingId = null;
  if (old) {
    try { old.close(); } catch (e) {}
  }
}

const BASE = MEETMAXXING_CONFIG.BASE_URL_BACKEND;
const WS_BASE = MEETMAXXING_CONFIG.WS_URL;
const STORAGE_CLEAR_KEYS = [
  "currentMeetingId",
  "activeMeetTabId",
  "activeMeetCode",
  "activeMeetingMaxParticipants",
  "copilot_state",
  "transcript",
  "meetingDetected",
  "meetingStartTime",
  "meetingTitle",
  "ccUnavailable",
  "tabAudioActive",
  "tabAudioPending",
];
const MEET_CODE_TTL_MS = 12 * 60 * 60 * 1000;
let tabAudioActive = false;
let isExplicitAuthClearing = false;

// ─── Auth state machine ─────────────────────────────────────────────────────
// The background worker is the single source of truth for auth. Content scripts
// and the sidebar read tokens from storage but never write/refresh them — they
// request via messages and the worker serializes refreshes.
//
// States:
//   "loading"       — worker just started, rehydrating from storage
//   "authenticated" — valid (non-expired) access token present
//   "anonymous"     — no token stored (user never signed in)
//   "expired"       — refresh failed; tokens cleared, user must log in again
let authState = "loading";
let activeAuthToken = "";
let activeRefreshToken = "";
let activeAuthSub = "";

const GITHUB_RELEASE_API = "https://api.github.com/repos/darshan-gowdaa/MeetMaxxing/releases/latest";
const GITHUB_RELEASES_WEB = "https://github.com/darshan-gowdaa/MeetMaxxing/releases/latest";
const UPDATE_ALARM_NAME = "checkUpdates";
const UPDATE_CHECK_INTERVAL_MIN = 720; // 12h
const UPDATE_THROTTLE_MS = 6 * 60 * 60 * 1000;
const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
let updateCheckInFlight = null;

function isUuid(val) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || "").trim());
}

function sanitizeErrorText(raw, fallback = "Something went wrong. Please try again.") {
  const text = String(raw || "").trim();
  if (!text) return fallback;
  if (
    text.length > 220 ||
    /^\s*[\[{]/.test(text) ||
    /"error"\s*:|FAILED_PRECONDITION|Exception|Traceback|\bHTTP\s+\d{3}\b|\bGitHub API\b|\bSupabase\b|\bQdrant\b|\bJWT\b/i.test(text)
  ) {
    if (/location|region|country|not supported/i.test(text)) {
      return "Provider blocked requests from the server region. Test again or switch providers.";
    }
    if (/rate\s*limit|quota|429/i.test(text)) {
      return "Service is temporarily busy. Please wait a moment and try again.";
    }
    if (/unauthorized|invalid.*key|401|403/i.test(text)) {
      return "Your session or provider key needs attention. Sign in or update your key in Settings.";
    }
    return fallback;
  }
  return text.replace(/\bBYOK\b/gi, "Custom Key");
}

function friendlyHttpError(status, fallback = "Unable to complete request. Please try again.") {
  if (status === 401 || status === 403) return "Your session expired. Sign in again to continue.";
  if (status === 404) return "This meeting could not be found. It may have ended.";
  if (status === 429) return "AI service is temporarily busy. Please wait a moment and try again.";
  if (status === 502 || status === 503 || status === 504) return "MeetMaxxing server is waking up. Retrying shortly.";
  if (status >= 500) return "Server had trouble completing that request. Please try again.";
  return fallback;
}

let refreshInFlight = null;          // single-flight lock (Promise|null)
let lastRefreshAttempt = 0;          // ms timestamp, rate-limits refresh HTTP calls
let lastRefreshTransient = false;    // true when last failure was 5xx/network outage
const REFRESH_MIN_INTERVAL = 10 * 1000;      // min 10s between refresh attempts
const REFRESH_THRESHOLD_MS = 2 * 60 * 1000;  // proactively refresh when <2min left

// WebSocket reconnect with exponential backoff (max ~5 attempts)
let wsReconnectAttempts = 0;
const WS_MAX_RECONNECT_ATTEMPTS = 5;
const WS_RECONNECT_BASE_DELAY = 2000;

// Cold-start detection (Render free tier sleeps; boot takes 30-60s)
let coldStartNotifiedAt = 0;
const COLD_START_NOTIFY_INTERVAL = 30 * 1000;

// ─── JWT helpers ─────────────────────────────────────────────────────────────
function base64UrlDecode(str) {
  str = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function parseJwtPayload(token) {
  if (!token) return null;
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    return JSON.parse(base64UrlDecode(payload));
  } catch (e) {
    return null;
  }
}

function parseJwtExp(token) {
  const json = parseJwtPayload(token);
  return typeof json?.exp === "number" ? json.exp * 1000 : NaN;
}

function parseJwtSub(token) {
  const json = parseJwtPayload(token);
  return typeof json?.sub === "string" ? json.sub : "";
}

function isTokenExpired(token) {
  const exp = parseJwtExp(token);
  return !isNaN(exp) && Date.now() >= exp;
}

function tokenIsExpiringSoon(token) {
  const exp = parseJwtExp(token);
  return !isNaN(exp) && (exp - Date.now()) < REFRESH_THRESHOLD_MS;
}

// ─── Auth state persistence + broadcast ──────────────────────────────────────
async function setAuthState(nextState) {
  authState = nextState;
  await ext.storage.set({ authState: nextState });
  ext.broadcast({ type: "AUTH_STATE_CHANGED", state: nextState });
}

async function clearAuth(nextState = "expired") {
  isExplicitAuthClearing = true;
  try {
    activeAuthToken = "";
    activeRefreshToken = "";
    activeAuthSub = "";
    await ext.storage.remove(["authToken", "authRefreshToken", "engineStatus", "engineUpdatedAt", "poweredBy"]);
    await setAuthState(nextState);
  } finally {
    isExplicitAuthClearing = false;
  }
}

async function resetSessionMeetingData(broadcastEnd = true) {
  closeActiveWebSocket();
  activeMeetingId = null;
  activeMeetTabId = null;
  activeMeetCode = "";
  activeMeetingMaxParticipants = 1;
  wsReconnectAttempts = 0;
  cachedTranscript = [];
  await stopTabAudioCapture();
  if (transcriptFlushTimer) { clearTimeout(transcriptFlushTimer); transcriptFlushTimer = null; }
  await ext.storage.remove([...STORAGE_CLEAR_KEYS, "meetCodeMap", "pendingEndMeetings"]);
  if (broadcastEnd) ext.broadcast({ type: "MEETING_ENDED" });
  await syncExtensionBadge();
}

async function applyAuthTokens(token, refreshToken = "") {
  await ensureRehydrated();
  const cleanToken = String(token || "").trim();
  const cleanRefresh = String(refreshToken || "").trim();
  if (!cleanToken) {
    return { ok: false, error: "Empty token" };
  }

  const prevSub = activeAuthSub;
  const nextSub = parseJwtSub(cleanToken);
  activeAuthToken = cleanToken;
  activeAuthSub = nextSub;
  if (cleanRefresh) activeRefreshToken = cleanRefresh;

  if (prevSub && nextSub && prevSub !== nextSub) {
    await resetSessionMeetingData(true);
  }

  const updates = { authToken: cleanToken };
  if (cleanRefresh) updates.authRefreshToken = cleanRefresh;
  await ext.storage.set(updates);

  if (!isTokenExpired(cleanToken)) {
    await setAuthState("authenticated");
    syncEnginePreferences();
    await resyncProvisionalMeetingAfterLogin();
    return { ok: true, state: authState };
  }

  if (activeRefreshToken) {
    const ok = await refreshAuthToken(true);
    if (ok) syncEnginePreferences();
    return { ok, state: authState };
  }

  await setAuthState("expired");
  return { ok: false, state: authState, error: "Token expired" };
}

async function performSignOut() {
  await ensureRehydrated();
  await clearAuth("anonymous");
  await resetSessionMeetingData(true);
  return { ok: true, state: "anonymous" };
}

// Exchange the stored refresh token for a new access token via the backend.
// Single-flight: concurrent 401s share one refresh; others wait and reuse it.
async function refreshAuthToken(forceBypass = false) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefresh(forceBypass);
  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}

async function doRefresh(forceBypass = false) {
  lastRefreshTransient = false;
  const r = await ext.storage.get(["authRefreshToken"]);
  if (!r.authRefreshToken) {
    // No refresh token: verify whether existing access token is still valid.
    const valid = Boolean(activeAuthToken && !isTokenExpired(activeAuthToken));
    await setAuthState(valid ? "authenticated" : (activeAuthToken ? "expired" : "anonymous"));
    return valid;
  }

  const expectedSub = activeAuthSub;
  const now = Date.now();
  if (!forceBypass && now - lastRefreshAttempt < REFRESH_MIN_INTERVAL) {
    if (activeAuthToken && !isTokenExpired(activeAuthToken)) return true;
    return false;
  }
  lastRefreshAttempt = now;

  try {
    const res = await fetch(`${BASE}/api/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: r.authRefreshToken }),
    });

    // If a newer login replaced the session while refresh was in flight, abort overwrite.
    if (activeAuthSub && expectedSub && activeAuthSub !== expectedSub) {
      return !isTokenExpired(activeAuthToken);
    }

    if (!res.ok) {
      if (res.status >= 500) {
        // Backend might be waking up or down. Don't wipe session!
        lastRefreshTransient = true;
        return false;
      }
      // 4xx error means token is actually invalid/expired
      await clearAuth("expired");
      return false;
    }

    const data = await res.json();
    if (!data.access_token) {
      await clearAuth("expired");
      return false;
    }

    activeAuthToken = data.access_token;
    activeAuthSub = parseJwtSub(data.access_token);
    const updates = { authToken: data.access_token };
    if (data.refresh_token) {
      activeRefreshToken = data.refresh_token;
      updates.authRefreshToken = data.refresh_token;
    }
    await ext.storage.set(updates);
    await setAuthState("authenticated");
    return true;
  } catch (e) {
    // Network errors (e.g., fetch failed entirely) or 5xx errors.
    // Do not clear tokens so they can try again when backend is awake.
    lastRefreshTransient = true;
    return false;
  }
}

// ─── Cold-start UX helpers ───────────────────────────────────────────────────
function notifyColdStart() {
  const now = Date.now();
  if (now - coldStartNotifiedAt < COLD_START_NOTIFY_INTERVAL) return;
  coldStartNotifiedAt = now;
  ext.storage.set({ backendStarting: true });
  ext.broadcast({ type: "BACKEND_STARTING" });
}

function notifyColdStartResolved() {
  const wasStarting = coldStartNotifiedAt > 0;
  coldStartNotifiedAt = 0;
  ext.storage.remove(["backendStarting"]);
  ext.broadcast({ type: "BACKEND_READY" });
  if (wasStarting && activeRefreshToken && (!activeAuthToken || tokenIsExpiringSoon(activeAuthToken))) {
    refreshAuthToken(true).catch(() => {});
  }
}

function isColdStartStatus(status) {
  return status === 502 || status === 503 || status === 504;
}

let isWakingServer = false;
async function wakeServer() {
  if (isWakingServer) return;
  isWakingServer = true;
  try {
    const res = await fetch(`${BASE}/health`, { method: "GET", cache: "no-store" });
    if (res.ok) {
      notifyColdStartResolved();
    } else if (isColdStartStatus(res.status)) {
      notifyColdStart();
    }
  } catch (e) {
    notifyColdStart();
  } finally {
    isWakingServer = false;
  }
}

// ─── Auth-aware fetch with 401 auto-retry ────────────────────────────────────
async function authFetch(url, options = {}) {
  await ensureRehydrated();
  if (!activeAuthToken) {
    const ok = await refreshAuthToken();
    if (!ok) {
      return { status: 401, ok: false, __authFailed: true, json: async () => ({ detail: "Session expired" }) };
    }
  }

  const headers = { ...options.headers, Authorization: `Bearer ${activeAuthToken}` };
  let res = await fetch(url, { ...options, headers });

  if (res.status === 401) {
    const ok = await refreshAuthToken(true);
    if (ok && activeAuthToken) {
      headers.Authorization = `Bearer ${activeAuthToken}`;
      res = await fetch(url, { ...options, headers });
    }
  }

  if (res.ok) notifyColdStartResolved();
  else if (isColdStartStatus(res.status)) notifyColdStart();

  return res;
}

let engineSyncInFlight = null;
async function syncEnginePreferences(hintPayload = null) {
  if (hintPayload && typeof hintPayload === "object") {
    const hintStatus = {
      mode: hintPayload.mode || "managed",
      isByok: hintPayload.mode === "manual",
      hasActiveKey: Boolean(hintPayload.hasActiveKey),
      missingByokKey: Boolean(hintPayload.missingByokKey),
      activeLabel: hintPayload.activeLabel || "MeetMaxxing AI (Default)",
      resolvedProvider: hintPayload.resolvedProvider || "managed",
      modelOverride: hintPayload.modelOverride || "",
      updatedAt: Date.now(),
    };
    await ext.storage.set({
      poweredBy: hintStatus.activeLabel,
      engineStatus: hintStatus,
      engineUpdatedAt: hintStatus.updatedAt,
    });
    ext.broadcast({ type: "ENGINE_UPDATED", engineStatus: hintStatus, poweredBy: hintStatus.activeLabel });
  }
  if (engineSyncInFlight) return engineSyncInFlight;
  engineSyncInFlight = (async () => {
    try {
      await ensureRehydrated();
      if (!activeAuthToken && !activeRefreshToken) return null;
      const res = await authFetch(`${BASE}/api/api-keys/model-preferences`);
      if (!res || !res.ok) return null;
      const data = await res.json();
      const mode = data?.mode || "managed";
      const hasActiveKey = Boolean(data?.has_active_key);
      const missingByokKey = Boolean(data?.missing_byok_key ?? (mode === "manual" && !hasActiveKey));
      const engineStatus = {
        mode,
        isByok: mode === "manual",
        hasActiveKey,
        missingByokKey,
        activeLabel: data?.active_label || "MeetMaxxing AI (Default)",
        resolvedProvider: data?.resolved_provider || "managed",
        modelOverride: data?.model_override || "",
        updatedAt: Date.now(),
      };
      await ext.storage.set({
        poweredBy: engineStatus.activeLabel,
        engineStatus,
        engineUpdatedAt: engineStatus.updatedAt,
      });
      ext.broadcast({ type: "ENGINE_UPDATED", engineStatus, poweredBy: engineStatus.activeLabel });
      return engineStatus;
    } catch {
      return null;
    } finally {
      engineSyncInFlight = null;
    }
  })();
  return engineSyncInFlight;
}

// ─── WebSocket ───────────────────────────────────────────────────────────────
function connectWebSocket(meetingId) {
  closeActiveWebSocket();
  if (!meetingId || !activeAuthToken || isTokenExpired(activeAuthToken)) return;

  // Both Chrome and Firefox append the token as a query param. (The old
  // comment claiming Firefox MV2 can't do this was stale — Firefox supports
  // query params on WebSocket URLs fine.)
  const wsUrl = `${WS_BASE}/ingest/ws/${meetingId}?token=${encodeURIComponent(activeAuthToken || "")}`;
  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch (e) {
    return;
  }
  ws = socket;
  wsMeetingId = meetingId;

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "copilot_update" && msg.data) {
        const targetId = msg.data.meeting_id || activeMeetingId;
        if (activeMeetingId && targetId && activeMeetingId !== targetId) return;
        const update = { ...msg.data, meeting_id: targetId };
        const patch = { copilot_state: update };
        if (update.powered_by) patch.poweredBy = update.powered_by;
        ext.storage.set(patch);
        ext.broadcast({ type: "COPILOT_UPDATE", data: update });
      } else if (msg.type === "live_caption_chunk" && msg.chunk) {
        // Skip WS echo for DOM chunks already emitted locally via INGEST_CHUNK
        const isEchoedDom = msg.chunk.source === "dom" && cachedTranscript.some((item) => {
          if (msg.chunk.utterance_id && item.utteranceId === msg.chunk.utterance_id) return true;
          return item.speaker === (msg.chunk.speaker || "Speaker") && item.text === (msg.chunk.text || "").trim();
        });
        if (!isEchoedDom) {
          persistChunk(msg.chunk);
          ext.broadcast({ type: "LIVE_CAPTION_CHUNK", chunk: msg.chunk });
        }
      }
    } catch (e) {}
  };

  socket.onopen = () => {
    if (ws !== socket) return;
    wsReconnectAttempts = 0;
    notifyColdStartResolved();
  };

  socket.onclose = (event) => {
    if (ws !== socket) return;
    ws = null;
    wsMeetingId = null;
    // 4401 = backend rejected the token → refresh (or expire) and reconnect if meeting active.
    if (event && event.code === 4401) {
      refreshAuthToken(true).then((ok) => {
        if (ok && activeMeetingId === meetingId) {
          connectWebSocket(meetingId);
        }
      });
      return;
    }
    if (activeMeetingId !== meetingId) return; // meeting ended or changed
    if (wsReconnectAttempts >= WS_MAX_RECONNECT_ATTEMPTS) {
      wsReconnectAttempts = 0;
      ext.broadcast({ type: "WS_RECONNECT_FAILED", meetingId });
      return;
    }
    const delay = WS_RECONNECT_BASE_DELAY * Math.pow(2, wsReconnectAttempts);
    wsReconnectAttempts++;
    if (delay >= 5000 && ext.api?.alarms?.create) {
      ext.api.alarms.create("wsReconnect", { delayInMinutes: Math.max(delay / 60000, 0.1) });
    } else {
      setTimeout(() => {
        if (activeMeetingId === meetingId && ws !== socket) connectWebSocket(meetingId);
      }, delay);
    }
  };

  socket.onerror = () => {
    if (ws !== socket) return;
    // Network errors / 503 during Render boot surface as a cold start.
    notifyColdStart();
  };
}

// ─── Keepalive alarm (keep Render awake + flush pending end calls) ───────────
function isMeetRoomUrl(url) {
  try {
    const u = new URL(url);
    if (!u.hostname.includes("meet.google.com")) return false;
    const p = (u.pathname || "/").trim();
    if (/^\/(landing|home|new|about|whoops|calling|getstarted|signin|login|auth|_\w*)(\/|$)/i.test(p)) {
      return false;
    }
    if (/^\/lookup\/[a-z0-9._-]+/i.test(p)) return true;
    return /^\/(?:u\/\d+\/)?[a-z]{2,5}-[a-z]{3,5}-[a-z]{2,5}(?:\/|$)/i.test(p);
  } catch (e) {
    return false;
  }
}

async function pruneMeetCodeMap(maxAgeMs = MEET_CODE_TTL_MS) {
  try {
    const res = await ext.storage.get(["meetCodeMap"]);
    const map = res.meetCodeMap;
    if (!map || typeof map !== "object") return;
    const now = Date.now();
    let changed = false;
    for (const [code, entry] of Object.entries(map)) {
      if (!entry || !entry.id || typeof entry.timestamp !== "number" || now - entry.timestamp > maxAgeMs) {
        delete map[code];
        changed = true;
      }
    }
    if (changed) await ext.storage.set({ meetCodeMap: map });
  } catch (e) {}
}

async function clearMeetCodeMapEntry(meetCode, meetingIdToClear) {
  try {
    const res = await ext.storage.get(["meetCodeMap"]);
    const map = res.meetCodeMap || {};
    let changed = false;
    if (meetCode && map[meetCode]) {
      delete map[meetCode];
      changed = true;
    }
    if (meetingIdToClear) {
      for (const [k, v] of Object.entries(map)) {
        if (v?.id === meetingIdToClear) {
          delete map[k];
          changed = true;
        }
      }
    }
    if (changed) await ext.storage.set({ meetCodeMap: map });
  } catch (e) {}
}

let flushingEndsPromise = null;
async function flushPendingEnds() {
  if (flushingEndsPromise) return flushingEndsPromise;
  flushingEndsPromise = (async () => {
    try {
      const res = await ext.storage.get(["pendingEndMeetings"]);
      const list = Array.isArray(res.pendingEndMeetings) ? res.pendingEndMeetings : [];
      if (list.length === 0) return;

      const now = Date.now();
      const remaining = [];
      for (const item of list) {
        if (!item?.meetingId || (item.queuedAt && now - item.queuedAt > 86400000)) continue;
        try {
          const r = await authFetch(`${BASE}/meeting/${item.meetingId}/end`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item.payload || { title: "Google Meet", attendees: [], max_participants: 1 }),
          });
          if (!r || (!r.ok && r.status !== 404 && r.status !== 403)) {
            remaining.push(item);
          }
        } catch (e) {
          remaining.push(item);
        }
      }
      await ext.storage.set({ pendingEndMeetings: remaining });
    } catch (e) {}
  })().finally(() => {
    flushingEndsPromise = null;
  });
  return flushingEndsPromise;
}

async function queueAndEndBackendMeeting(meetingIdToEnd, payload) {
  if (!meetingIdToEnd) return;
  try {
    const res = await ext.storage.get(["pendingEndMeetings"]);
    const list = Array.isArray(res.pendingEndMeetings) ? res.pendingEndMeetings : [];
    const filtered = list.filter((item) => item?.meetingId && item.meetingId !== meetingIdToEnd);
    filtered.push({ meetingId: meetingIdToEnd, payload, queuedAt: Date.now() });
    await ext.storage.set({ pendingEndMeetings: filtered });
  } catch (e) {}
  await flushPendingEnds();
}

function setupKeepaliveAlarm() {
  if (!ext.api.alarms || !ext.api.alarms.onAlarm) return;
  const ensureAlarm = (name, opts) => {
    try {
      if (ext.api.alarms.get) {
        const maybeP = ext.api.alarms.get(name, (existing) => {
          void ext.runtime?.lastError;
          if (!existing) ext.api.alarms.create(name, opts);
        });
        if (maybeP && typeof maybeP.then === "function") {
          maybeP.then((existing) => { if (!existing) ext.api.alarms.create(name, opts); }).catch(() => {});
        }
      } else {
        ext.api.alarms.create(name, opts);
      }
    } catch (e) {}
  };
  ensureAlarm("meetingKeepalive", { periodInMinutes: 13 });
  ensureAlarm("syncMeetings", { periodInMinutes: 1 });
  ensureAlarm(UPDATE_ALARM_NAME, { periodInMinutes: UPDATE_CHECK_INTERVAL_MIN });
  ext.api.alarms.onAlarm.addListener(async (a) => {
    if (a.name === "meetingKeepalive") {
      await ensureRehydrated();
      if (activeMeetingId) {
        // Cheap ping — /health does not hit Qdrant.
        fetch(`${BASE}/health`).catch(() => {});
      }
      await flushPendingEnds();
    } else if (a.name === "syncMeetings") {
      await ensureRehydrated();
      await flushPendingEnds();
    } else if (a.name === "wsReconnect") {
      await ensureRehydrated();
      if (activeMeetingId && (!ws || ws.readyState === WebSocket.CLOSED)) {
        connectWebSocket(activeMeetingId);
      }
    } else if (a.name === UPDATE_ALARM_NAME) {
      await checkForExtensionUpdates(false);
    }
  });
}

// ─── GitHub Release Update Checker ──────────────────────────────────────────
function compareSemver(a, b) {
  const parse = (v) => {
    const cleaned = String(v || "").trim().replace(/^v/i, "");
    const [core, pre = ""] = cleaned.split("-", 2);
    const nums = core.split(".").map((n) => parseInt(n, 10) || 0);
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] || 0;
    const db = pb.nums[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

function pickReleaseAssetUrl(releaseData) {
  const assets = Array.isArray(releaseData?.assets) ? releaseData.assets : [];
  const preferredRe = ext.isFx ? /firefox.*\.zip$/i : /chrome.*\.zip$/i;
  const preferred = assets.find((a) => preferredRe.test(a?.name || "") && a?.browser_download_url);
  if (preferred) return preferred.browser_download_url;
  const anyZip = assets.find((a) => /\.zip$/i.test(a?.name || "") && a?.browser_download_url);
  if (anyZip) return anyZip.browser_download_url;
  return releaseData?.html_url || GITHUB_RELEASES_WEB;
}

async function syncExtensionBadge() {
  if (!ext.setBadge) return;
  try {
    const st = await ext.storage.get(["availableUpdate", "ignoredVersion", "updateSnoozeUntil"]);
    const upd = st?.availableUpdate;
    const now = Date.now();
    const updateActive = Boolean(
      upd?.version &&
      upd.version !== st.ignoredVersion &&
      (!st.updateSnoozeUntil || now >= st.updateSnoozeUntil)
    );
    if (updateActive) {
      ext.setBadge("NEW", "#0842a0", "#d6e3ff");
    } else if (activeMeetingId) {
      ext.setBadge("LIVE", "#0d3f23", "#89f5a8");
    } else {
      ext.setBadge("", "#0842a0", "#ffffff");
    }
  } catch (e) {}
}

function buildUpdatePayload(releaseData, currentVersion) {
  const rawTag = String(releaseData?.tag_name || "").trim();
  const version = rawTag.replace(/^v/i, "");
  return {
    version,
    tagName: rawTag || `v${version}`,
    name: releaseData?.name || rawTag || `v${version}`,
    body: releaseData?.body || "",
    publishedAt: releaseData?.published_at || "",
    releaseUrl: releaseData?.html_url || GITHUB_RELEASES_WEB,
    downloadUrl: pickReleaseAssetUrl(releaseData),
    currentVersion,
  };
}

async function checkForExtensionUpdates(force = false) {
  if (updateCheckInFlight && !force) return updateCheckInFlight;
  const run = (async () => {
    const currentVersion = ext.runtime?.getManifest?.()?.version || "0.0.0";
    try {
      const stored = await ext.storage.get([
        "updateEtag",
        "lastUpdateCheckAt",
        "ignoredVersion",
        "updateSnoozeUntil",
        "availableUpdate",
        "latestReleaseInfo",
      ]);

      // Clear stale update/ignore state automatically once the extension is updated
      if (stored.availableUpdate?.version && compareSemver(stored.availableUpdate.version, currentVersion) <= 0) {
        await ext.storage.remove(["availableUpdate", "updateSnoozeUntil"]);
        stored.availableUpdate = null;
        stored.updateSnoozeUntil = 0;
      }
      if (stored.ignoredVersion && compareSemver(stored.ignoredVersion, currentVersion) <= 0) {
        await ext.storage.remove(["ignoredVersion"]);
        stored.ignoredVersion = "";
      }

      const now = Date.now();
      if (!force && stored.lastUpdateCheckAt && (now - stored.lastUpdateCheckAt) < UPDATE_THROTTLE_MS) {
        await syncExtensionBadge();
        return {
          ok: true,
          cached: true,
          version: currentVersion,
          availableUpdate: stored.availableUpdate || null,
          latestRelease: stored.latestReleaseInfo || stored.availableUpdate || null,
        };
      }

      const headers = { Accept: "application/vnd.github+json" };
      if (!force && stored.updateEtag) {
        headers["If-None-Match"] = stored.updateEtag;
      }

      const res = await fetch(GITHUB_RELEASE_API, { headers, cache: "no-store" });
      let releaseInfo = stored.latestReleaseInfo || null;

      if (res.status === 304) {
        await ext.storage.set({ lastUpdateCheckAt: now });
      } else if (res.ok) {
        const etag = res.headers?.get?.("ETag") || "";
        const json = await res.json();
        releaseInfo = buildUpdatePayload(json, currentVersion);
        await ext.storage.set({
          updateEtag: etag,
          lastUpdateCheckAt: now,
          latestReleaseInfo: releaseInfo,
        });
      } else {
        const errMsg = res.status === 403 || res.status === 429
          ? "Update service is busy. Try again in a moment."
          : "Unable to check for updates right now.";
        return {
          ok: false,
          version: currentVersion,
          error: errMsg,
          latestRelease: releaseInfo,
        };
      }

      if (!releaseInfo?.version || compareSemver(releaseInfo.version, currentVersion) <= 0) {
        await ext.storage.remove(["availableUpdate"]);
        await syncExtensionBadge();
        ext.broadcast({ type: "UPDATE_STATE_CHANGED", availableUpdate: null, version: currentVersion, latestRelease: releaseInfo || null });
        return {
          ok: true,
          upToDate: true,
          version: currentVersion,
          availableUpdate: null,
          latestRelease: releaseInfo || null,
        };
      }

      const isIgnored = stored.ignoredVersion === releaseInfo.version;
      const isSnoozed = Boolean(stored.updateSnoozeUntil && now < stored.updateSnoozeUntil);
      if (force || (!isIgnored && !isSnoozed)) {
        const nextUpdate = { ...releaseInfo, currentVersion };
        if (force) await ext.storage.remove(["updateSnoozeUntil", "ignoredVersion"]);
        await ext.storage.set({ availableUpdate: nextUpdate });
        await syncExtensionBadge();
        ext.broadcast({ type: "UPDATE_STATE_CHANGED", availableUpdate: nextUpdate, version: currentVersion, latestRelease: nextUpdate });
        return { ok: true, upToDate: false, version: currentVersion, availableUpdate: nextUpdate, latestRelease: nextUpdate };
      }

      await ext.storage.remove(["availableUpdate"]);
      await syncExtensionBadge();
      return {
        ok: true,
        suppressed: true,
        latestVersion: releaseInfo.version,
        version: currentVersion,
        availableUpdate: null,
        latestRelease: releaseInfo,
      };
    } catch (err) {
      return { ok: false, version: currentVersion, error: "Unable to reach update service." };
    }
  })();

  if (!force) {
    updateCheckInFlight = run.finally(() => { updateCheckInFlight = null; });
    return updateCheckInFlight;
  }
  return run;
}

// ─── Meeting lifecycle ───────────────────────────────────────────────────────
async function drainPendingTranscriptSends(timeoutMs = 2000) {
  if (pendingTranscriptSends.size === 0) return;
  try {
    await Promise.race([
      Promise.allSettled([...pendingTranscriptSends]),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  } catch {}
}

async function handleMeetingEnd(explicitTitle) {
  const meetingIdToEnd = activeMeetingId;
  const codeToClear = activeMeetCode;
  const maxP = activeMeetingMaxParticipants;
  await drainPendingTranscriptSends();
  closeActiveWebSocket();
  wsReconnectAttempts = 0;
  await stopTabAudioCapture();
  activeMeetingId = null;
  activeMeetTabId = null;
  activeMeetCode = "";
  activeMeetingMaxParticipants = 1;
  cachedTranscript = [];
  if (transcriptFlushTimer) { clearTimeout(transcriptFlushTimer); transcriptFlushTimer = null; }
  await ext.storage.remove(STORAGE_CLEAR_KEYS);
  await clearMeetCodeMapEntry(codeToClear, meetingIdToEnd);
  await syncExtensionBadge();
  ext.broadcast({ type: "MEETING_ENDED", meetingId: meetingIdToEnd });
  if (meetingIdToEnd) {
    await queueAndEndBackendMeeting(meetingIdToEnd, {
      title: explicitTitle || "Google Meet",
      attendees: [],
      max_participants: maxP || 1,
    });
  }
}

// In-memory transcript buffer to prevent async storage write races & reduce storage churn
let cachedTranscript = [];
let transcriptFlushTimer = null;

function flushTranscriptToStorage() {
  if (transcriptFlushTimer) {
    clearTimeout(transcriptFlushTimer);
    transcriptFlushTimer = null;
  }
  ext.storage.set({ transcript: [...cachedTranscript] });
}

function normalizeForDedup(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function isRevisionOverlap(oldText, newText) {
  const oldNorm = normalizeForDedup(oldText);
  const newNorm = normalizeForDedup(newText);
  if (!oldNorm || !newNorm) return false;
  if (oldNorm === newNorm || newNorm.startsWith(oldNorm) || oldNorm.startsWith(newNorm) || newNorm.includes(oldNorm)) {
    return true;
  }
  const oldWords = oldNorm.split(" ");
  const newWords = newNorm.split(" ");
  if (oldWords.length >= 2 && newWords.length >= 2 && oldWords[0] === newWords[0]) {
    const oldSet = new Set(oldWords);
    let shared = 0;
    for (const w of newWords) if (oldSet.has(w)) shared++;
    if (shared / Math.max(1, Math.min(oldWords.length, newWords.length)) >= 0.6) return true;
  }
  return false;
}

function persistChunk(chunk) {
  const now = Date.now();
  const speaker = chunk.speaker || "Speaker";
  const newText = (chunk.text || "").trim();
  if (!newText) return;
  const utteranceId = chunk.utteranceId || chunk.utterance_id || undefined;
  const isFinal = chunk.isFinal !== undefined ? Boolean(chunk.isFinal) : true;

  // 1. Update matching utteranceId bubble in place (interim -> revision -> final)
  if (utteranceId) {
    for (let i = cachedTranscript.length - 1; i >= Math.max(0, cachedTranscript.length - 10); i--) {
      if (cachedTranscript[i].utteranceId === utteranceId) {
        cachedTranscript[i] = {
          ...cachedTranscript[i],
          speaker,
          text: newText,
          isFinal,
          timestamp: now,
          source: chunk.source || cachedTranscript[i].source,
        };
        if (!transcriptFlushTimer) transcriptFlushTimer = setTimeout(flushTranscriptToStorage, 250);
        return;
      }
    }
  }

  // 2. Fallback deduplication / merge for same speaker within 15s
  if (cachedTranscript.length > 0) {
    const last = cachedTranscript[cachedTranscript.length - 1];
    if (last.speaker === speaker && now - (last.timestamp || 0) < 15000) {
      if (isRevisionOverlap(last.text, newText)) {
        const lastNorm = normalizeForDedup(last.text);
        const newNorm = normalizeForDedup(newText);
        // Only merge if last wasn't a finalized unrelated sentence or new text supersedes it
        if (!last.isFinal || newNorm.startsWith(lastNorm) || newNorm.includes(lastNorm) || lastNorm === newNorm) {
          cachedTranscript[cachedTranscript.length - 1] = {
            ...last,
            utteranceId: utteranceId || last.utteranceId,
            text: newText.length >= last.text.length || !last.isFinal ? newText : last.text,
            isFinal: isFinal || Boolean(last.isFinal),
            timestamp: now,
          };
          if (!transcriptFlushTimer) transcriptFlushTimer = setTimeout(flushTranscriptToStorage, 250);
          return;
        }
      }
    }
  }

  cachedTranscript.push({ utteranceId, isFinal, speaker, text: newText, timestamp: now, source: chunk.source });
  if (!transcriptFlushTimer) transcriptFlushTimer = setTimeout(flushTranscriptToStorage, 250);
}

// Build recap text from raw backend response
function buildRecapText(data, targetId) {
  let recapText = data.recap?.trim()
    ? `**Recap**\n${data.recap}`
    : "Meeting is still in early stages or no speech captured yet. Keep talking for a richer recap.";
  if (data.current_topic && data.current_topic !== "Unknown")
    recapText += `\n\n**Current Topic**\n${data.current_topic}`;
  if (data.key_decisions_so_far?.length)
    recapText += `\n\n**Decisions**\n- ${data.key_decisions_so_far.join("\n- ")}`;
  if (data.who_said_what?.length)
    recapText += `\n\n**Who said what**\n- ${data.who_said_what.join("\n- ")}`;
  return { recap: recapText, meeting_id: data.meeting_id || targetId, powered_by: data.powered_by };
}

// Push update to storage + broadcast
async function pushUpdate(updateData, targetId) {
  if (activeMeetingId && targetId && activeMeetingId !== targetId) return;
  const res = await ext.storage.get(["copilot_state"]);
  const tagged = { ...(res.copilot_state || {}), ...updateData, meeting_id: updateData.meeting_id || targetId };
  const patch = { copilot_state: tagged };
  if (tagged.powered_by) patch.poweredBy = tagged.powered_by;
  await ext.storage.set(patch);
  ext.broadcast({ type: "COPILOT_UPDATE", data: tagged });
}

// ─── Rehydrate in-memory state from storage (worker cold start) ──────────────
async function rehydrateState() {
  // Auth: single source of truth lives here.
  const auth = await ext.storage.get(["authToken", "authRefreshToken"]);
  activeAuthToken = auth.authToken || "";
  activeRefreshToken = auth.authRefreshToken || "";
  activeAuthSub = parseJwtSub(activeAuthToken);

  if (!activeAuthToken && !activeRefreshToken) {
    await setAuthState("anonymous");
  } else if (activeAuthToken && !isTokenExpired(activeAuthToken)) {
    await setAuthState("authenticated");
    // Refresh proactively on startup to extend session
    if (activeRefreshToken) refreshAuthToken();
  } else {
    // Expired/missing access token with a refresh token → try to refresh.
    const ok = await refreshAuthToken();
    if (!ok && !(activeAuthToken && !isTokenExpired(activeAuthToken))) {
      if (lastRefreshTransient) {
        await setAuthState(activeAuthToken ? "authenticated" : "loading");
        notifyColdStart();
      } else {
        await setAuthState("expired");
      }
    }
  }

  // Meeting: re-attach only if a Meet tab is actually still open; otherwise the
  // stored id is stale from a crash and would leave the worker confused.
  const storedTrans = await ext.storage.get(["transcript"]);
  if (Array.isArray(storedTrans.transcript)) {
    cachedTranscript = storedTrans.transcript;
  }
  await pruneMeetCodeMap();

  const meet = await ext.storage.get(["currentMeetingId", "activeMeetTabId", "activeMeetCode", "meetCode", "activeMeetingMaxParticipants"]);
  activeMeetCode = meet.activeMeetCode || meet.meetCode || "";
  if (meet.activeMeetingMaxParticipants) activeMeetingMaxParticipants = meet.activeMeetingMaxParticipants;
  if (meet.currentMeetingId) {
    const tabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
    const matchingTab =
      (activeMeetCode && tabs.find((t) => t.url && t.url.includes(activeMeetCode))) ||
      tabs.find((t) => t.id === meet.activeMeetTabId && isMeetRoomUrl(t.url)) ||
      tabs.find((t) => isMeetRoomUrl(t.url)) ||
      null;
    let tabSaysEnded = false;
    if (matchingTab?.id && matchingTab.status !== "loading") {
      let tabState = await ext.sendTabMessage(matchingTab.id, { type: "GET_MEET_STATE" });
      if (tabState === null && matchingTab.status === "complete") {
        await new Promise((r) => setTimeout(r, 400));
        tabState = await ext.sendTabMessage(matchingTab.id, { type: "GET_MEET_STATE" });
      }
      if (!tabState || tabState.inCall === false) {
        let otherLive = null;
        for (const t of tabs) {
          if (!t.id || t.id === matchingTab.id || !isMeetRoomUrl(t.url)) continue;
          const altState = await ext.sendTabMessage(t.id, { type: "GET_MEET_STATE" });
          if (altState?.inCall) { otherLive = t; break; }
        }
        if (otherLive) {
          matchingTab.id = otherLive.id;
        } else if (tabState && tabState.inCall === false) {
          tabSaysEnded = true;
        } else if (matchingTab.status === "complete") {
          tabSaysEnded = true;
        }
      }
    }
    if (!matchingTab || tabSaysEnded) {
      const staleId = meet.currentMeetingId;
      const staleCode = activeMeetCode;
      const staleMaxP = activeMeetingMaxParticipants;
      activeMeetingId = null;
      activeMeetTabId = null;
      activeMeetCode = "";
      cachedTranscript = [];
      stopTabAudioCapture();
      if (transcriptFlushTimer) { clearTimeout(transcriptFlushTimer); transcriptFlushTimer = null; }
      await ext.storage.remove(STORAGE_CLEAR_KEYS);
      await clearMeetCodeMapEntry(staleCode, staleId);
      queueAndEndBackendMeeting(staleId, { title: "Google Meet", attendees: [], max_participants: staleMaxP || 1 });
    } else {
      activeMeetingId = meet.currentMeetingId;
      activeMeetTabId = matchingTab.id || null;
      ext.storage.set({ activeMeetTabId });
      // Re-establish the WS connection for the still-live meeting.
      connectWebSocket(activeMeetingId);
    }
  } else {
    activeMeetingId = null;
    activeMeetTabId = null;
    activeMeetCode = "";
  }
  await syncExtensionBadge();
  flushPendingEnds();
}

// ─── Init ────────────────────────────────────────────────────────────────────
setupKeepaliveAlarm();
ext.setRefreshAlarm(refreshAuthToken);
let rehydratePromise = rehydrateState();
async function ensureRehydrated() {
  try { await rehydratePromise; } catch {}
}
wakeServer();

const MEET_CONTENT_FILES = ["config.js", "compat.js", "content-captions.js", "content-ui.js", "content-panel.js", "content.js"];
const MEET_CONTENT_CSS = ["styles/injected-panel.css"];

async function injectMeetScripts(tabId) {
  if (!tabId) return false;
  try {
    if (ext.api?.scripting?.executeScript) {
      await ext.api.scripting.executeScript({ target: { tabId }, files: MEET_CONTENT_FILES });
      await ext.api.scripting.insertCSS({ target: { tabId }, files: MEET_CONTENT_CSS });
      return true;
    }
    if (ext.api?.tabs?.executeScript) {
      for (const file of MEET_CONTENT_FILES) {
        await ext.api.tabs.executeScript(tabId, { file });
      }
      if (ext.api?.tabs?.insertCSS) {
        for (const cssFile of MEET_CONTENT_CSS) {
          await ext.api.tabs.insertCSS(tabId, { file: cssFile });
        }
      }
      return true;
    }
  } catch (e) {}
  return false;
}

if (ext.runtime.onStartup) ext.runtime.onStartup.addListener(() => { rehydratePromise = rehydrateState(); wakeServer(); checkForExtensionUpdates(false); });
if (ext.runtime.onInstalled) {
  ext.runtime.onInstalled.addListener((details) => {
    rehydratePromise = rehydrateState();
    wakeServer();
    checkForExtensionUpdates(false);
    if (details?.reason === "install" || details?.reason === "update") {
      ext.tabs.query({ url: "https://meet.google.com/*" }).then((tabs) => {
        for (const t of tabs || []) {
          if (t?.id) injectMeetScripts(t.id);
        }
      }).catch(() => {});
    }
  });
}

async function resyncProvisionalMeetingAfterLogin() {
  await ensureRehydrated();
  if (!activeAuthToken || isTokenExpired(activeAuthToken)) return;
  if (!activeMeetingId || isUuid(activeMeetingId)) return;
  const code = activeMeetCode || activeMeetingId;
  try {
    const title = code ? `Meet - ${code}` : "Meet - Live Session";
    const r = await authFetch(`${BASE}/ingest/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, attendees: [], meet_code: code, google_meet_link: code }),
    });
    if (r && r.ok) {
      const data = await r.json();
      if (data?.meeting_id && activeMeetingId && !isUuid(activeMeetingId)) {
        const canonicalId = data.meeting_id;
        activeMeetingId = canonicalId;
        await ext.storage.set({ currentMeetingId: canonicalId });
        if (activeMeetTabId) ext.sendTabMessage(activeMeetTabId, { type: "UPDATE_MEETING_ID", meetingId: canonicalId });
        connectWebSocket(canonicalId);
        ext.broadcast({ type: "MEETING_STARTED", meetingId: canonicalId, title, reused: true });
        await syncExtensionBadge();
      }
    }
  } catch (e) {}
}

ext.storageOnChanged.addListener(async (changes, area) => {
  if (area !== "local") return;
  await ensureRehydrated();
  if (changes.authRefreshToken) {
    activeRefreshToken = changes.authRefreshToken.newValue || "";
  }
  if (changes.authToken) {
    const nextToken = changes.authToken.newValue || "";
    const prevSub = activeAuthSub;
    const nextSub = parseJwtSub(nextToken);
    activeAuthToken = nextToken;
    activeAuthSub = nextSub;

    if (!nextToken) {
      if (!isExplicitAuthClearing && authState !== "anonymous") {
        await ext.storage.remove(["authRefreshToken"]);
        await resetSessionMeetingData(true);
        await setAuthState("anonymous");
      }
      return;
    }

    // Account switched: reset cached meeting IDs / pending ends so old-account IDs never bleed across logins
    if (prevSub && nextSub && prevSub !== nextSub) {
      await resetSessionMeetingData(true);
    }

    if (!isTokenExpired(activeAuthToken)) {
      await setAuthState("authenticated");
      syncEnginePreferences();
      await resyncProvisionalMeetingAfterLogin();
    } else if (activeRefreshToken) {
      await refreshAuthToken(true);
    } else {
      await setAuthState("expired");
    }
  }
});

if (ext.commandsOnCommand) {
  ext.commandsOnCommand.addListener(async (command) => {
    if (command !== "toggle-panel") return;
    const tabs = await ext.tabs.query({ active: true, currentWindow: true });
    let target = tabs?.[0];
    if (!target?.id || !target.url?.includes("meet.google.com")) {
      const meetTabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
      target = (meetTabs || []).find((t) => isMeetRoomUrl(t.url)) || meetTabs?.[0];
    }
    if (target?.id) {
      const res = await ext.sendTabMessage(target.id, { type: "TOGGLE_PANEL" });
      if (!res && await injectMeetScripts(target.id)) {
        await ext.sendTabMessage(target.id, { type: "TOGGLE_PANEL_OPEN" });
      }
    }
  });
}

ext.onActionClicked(async (tab) => {
  wakeServer();
  await ensureRehydrated();
  if (tab?.id && tab.url && tab.url.includes("meet.google.com")) {
    const st = await ext.storage.get(["tabAudioPending"]);
    if (st?.tabAudioPending && activeMeetingId) {
      await ext.storage.set({ tabAudioPending: false });
      const audioRes = await startTabAudioCapture(tab.id, activeMeetingId);
      const panelRes = await ext.sendTabMessage(tab.id, { type: "TOGGLE_PANEL_OPEN" });
      if (!panelRes && await injectMeetScripts(tab.id)) {
        await ext.sendTabMessage(tab.id, { type: "TOGGLE_PANEL_OPEN" });
      }
      if (!audioRes?.ok && audioRes?.error) {
        ext.broadcast({ type: "MIC_ERROR", message: audioRes.error });
      }
      return;
    }

    const res = await ext.sendTabMessage(tab.id, { type: "TOGGLE_PANEL" });
    if (!res && await injectMeetScripts(tab.id)) {
      await ext.sendTabMessage(tab.id, { type: "TOGGLE_PANEL_OPEN" });
    }
    return;
  }

  // Outside Google Meet (non-Meet tabs cannot frame extension pages under CSP),
  // focus an existing Meet tab or launch Google Meet where the sidebar loads directly.
  try {
    const meetTabs = await ext.tabs.query({ url: "https://meet.google.com/*" });
    if (meetTabs && meetTabs.length > 0) {
      const target = meetTabs[0];
      if (ext.api?.windows?.update && target.windowId) {
        try { ext.api.windows.update(target.windowId, { focused: true }); } catch (e) {}
      }
      ext.tabs.update(target.id, { active: true });
      ext.sendTabMessage(target.id, { type: "TOGGLE_PANEL_OPEN" });
      return;
    }
  } catch (e) {}

  ext.tabs.create({ url: "https://meet.google.com" });
});

ext.tabs.onRemoved.addListener(async (tabId) => {
  await ensureRehydrated();
  if (activeMeetTabId === tabId) {
    const tabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
    const alt = tabs.find((t) => t.id !== tabId && (activeMeetCode ? t.url?.includes(activeMeetCode) : isMeetRoomUrl(t.url)));
    if (alt?.id) {
      activeMeetTabId = alt.id;
      ext.storage.set({ activeMeetTabId });
    } else {
      await handleMeetingEnd();
    }
  }
});

ext.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  await ensureRehydrated();
  if (activeMeetTabId === tabId && !isMeetRoomUrl(changeInfo.url)) {
    const tabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
    const alt = tabs.find((t) => t.id !== tabId && (activeMeetCode ? t.url?.includes(activeMeetCode) : isMeetRoomUrl(t.url)));
    if (alt?.id) {
      activeMeetTabId = alt.id;
      ext.storage.set({ activeMeetTabId });
    } else {
      await handleMeetingEnd();
    }
  }
});

// Chrome-only: offscreen tab audio capture
async function ensureOffscreenDocument() {
  if (ext.isFx || !ext.api.offscreen) return;
  if (ext.runtime.getContexts) {
    const existing = await ext.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    if (existing.length > 0) return;
  }
  await ext.api.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "Capture Google Meet tab audio for real-time AI transcription",
  });
}

async function stopTabAudioCapture() {
  tabAudioActive = false;
  try { await ext.storage.set({ tabAudioActive: false, tabAudioPending: false }); } catch (e) {}
  if (ext.isFx || !ext.api?.offscreen) return;
  try {
    if (ext.runtime.getContexts) {
      const existing = await ext.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
      if (!existing || existing.length === 0) return;
    }
    await ext.runtime.sendMessage({ target: "offscreen", type: "STOP_CAPTURE" });
  } catch (e) {}
}

async function startTabAudioCapture(tabId, meetingId) {
  if (ext.isFx || !ext.api?.tabCapture?.getMediaStreamId || !ext.api?.offscreen) {
    return { ok: false, error: "Tab audio capture is only available in Chrome." };
  }
  if (!tabId || !meetingId) {
    return { ok: false, error: "Open an active Google Meet call tab to capture audio." };
  }
  try {
    const streamId = await new Promise((resolve, reject) => {
      ext.api.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
        const err = ext.runtime?.lastError;
        if (err) reject(new Error(err.message || "tabCapture failed"));
        else if (!id) reject(new Error("Empty media stream ID"));
        else resolve(id);
      });
    });
    await ensureOffscreenDocument();
    const captureRes = await ext.runtime.sendMessage({
      target: "offscreen",
      type: "START_CAPTURE",
      streamId,
      meetingId,
    });
    if (captureRes && captureRes.ok === false) {
      return { ok: false, error: captureRes.error || "Could not start tab audio capture." };
    }
    tabAudioActive = true;
    await ext.storage.set({ tabAudioActive: true, tabAudioPending: false, ccUnavailable: false });
    return { ok: true };
  } catch (err) {
    const raw = String(err?.message || err || "");
    const needsGesture = /invoked|gesture|activeTab/i.test(raw);
    if (needsGesture) {
      await ext.storage.set({ tabAudioPending: true });
    }
    return {
      ok: false,
      needsToolbarClick: needsGesture,
      error: needsGesture
        ? "Click the MeetMaxxing toolbar icon once while on Google Meet to allow tab audio."
        : "Could not start tab audio capture. Check browser permissions and try again.",
    };
  }
}

// ─── Message router ──────────────────────────────────────────────────────────
ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  if (msg.type === "WAKE_SERVER") {
    wakeServer();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "GRANT_CONSENT") {
    ext.storage.set({ mm_consent_granted: true });
    ext.broadcast({ type: "CONSENT_GRANTED" });
    ensureRehydrated().then(async () => {
      const sentIds = new Set();
      if (activeMeetTabId) {
        sentIds.add(activeMeetTabId);
        ext.sendTabMessage(activeMeetTabId, { type: "GRANT_CONSENT" });
      }
      const meetTabs = await ext.tabs.query({ url: "https://meet.google.com/*" });
      for (const t of meetTabs || []) {
        if (t.id && !sentIds.has(t.id)) {
          sentIds.add(t.id);
          ext.sendTabMessage(t.id, { type: "GRANT_CONSENT" });
        }
      }
    });
    sendResponse({ ok: true });
    return false;
  }

  // ── Auth messages (single source of truth) ────────────────────────────────
  if (msg.type === "GET_AUTH_STATE") {
    ensureRehydrated().then(() => {
      sendResponse({ state: authState, authenticated: authState === "authenticated" });
    });
    return true;
  }

  if (msg.type === "AUTH_TOKEN_UPDATED") {
    applyAuthTokens(msg.token, msg.refreshToken)
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, error: "Could not save your sign-in session." }));
    return true;
  }

  if (msg.type === "SIGN_OUT") {
    performSignOut()
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, error: "Could not sign out cleanly." }));
    return true;
  }

  if (msg.type === "ENGINE_CONFIG_UPDATED" || msg.type === "GET_ENGINE_PREFERENCES") {
    syncEnginePreferences(msg.payload || null)
      .then((engineStatus) => sendResponse({ ok: Boolean(engineStatus), engineStatus }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.type === "REFRESH_AUTH") {
    ensureRehydrated().then(() => refreshAuthToken(true)).then((ok) => {
      if (ok) syncEnginePreferences();
      sendResponse({ ok, state: authState, authenticated: authState === "authenticated", transient: lastRefreshTransient });
    });
    return true;
  }

  if (msg.type === "REPORT_401" || msg.type === "AUTH_EXPIRED") {
    // Sidebar/content hit a 401 — trigger refresh; if it fails the state
    // machine flips to "expired" and all contexts are notified.
    refreshAuthToken(true);
    sendResponse({ state: authState });
    return false;
  }

  // ── Meeting messages ───────────────────────────────────────────────────────
  if (msg.type === "SYNC_MEETING_STATE") {
    (async () => {
      await ensureRehydrated();
      await flushPendingEnds();
      const meetTabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
      const roomTabs = (meetTabs || []).filter((t) => isMeetRoomUrl(t.url));
      let liveTab = null;
      let liveState = null;

      for (const t of roomTabs) {
        if (!t.id) continue;
        const st = await ext.sendTabMessage(t.id, { type: "GET_MEET_STATE" });
        if (st && st.inCall) {
          liveTab = t;
          liveState = st;
          break;
        }
      }

      if (liveTab && liveState) {
        activeMeetTabId = liveTab.id;
        if (liveState.meetCode) activeMeetCode = liveState.meetCode;
        ext.storage.set({ activeMeetTabId, activeMeetCode, meetingDetected: true });
        sendResponse({ active: Boolean(activeMeetingId || liveState.meetingId), meetingId: activeMeetingId || liveState.meetingId || null });
        return;
      }

      // If no Meet room tab is open or none is in call while stale currentMeetingId lingered
      if (activeMeetingId && (roomTabs.length === 0 || (!liveTab && roomTabs.every((t) => t.status !== "loading")))) {
        await handleMeetingEnd();
      } else if (!activeMeetingId && !liveTab) {
        await ext.storage.remove(["meetingDetected"]);
      }
      sendResponse({ active: Boolean(activeMeetingId), meetingId: activeMeetingId || null });
    })().catch(() => sendResponse({ active: false, meetingId: null }));
    return true;
  }

  if (msg.type === "START_MEETING") {
    const meetCode = msg.meetCode || "";
    let title = msg.title || "";
    if (meetCode.length >= 3 && !title.startsWith("Meet - ")) title = `Meet - ${meetCode}`;
    else if (!title || title === "Google Meet") title = meetCode ? `Meet - ${meetCode}` : "Meet - Live Session";

    const tabId = sender?.tab?.id || null;
    let responded = false;
    const safeRespond = (payload) => {
      if (responded) return;
      responded = true;
      try { sendResponse(payload); } catch {}
    };

    withLifecycleLock(async () => {
      await ensureRehydrated();
      const now = Date.now();
      const sameOngoingCall = Boolean(
        activeMeetingId &&
        meetCode &&
        activeMeetCode === meetCode &&
        isUuid(activeMeetingId)
      );
      const provisionalId = sameOngoingCall
        ? activeMeetingId
        : (msg.fallbackId || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : "live_" + now));

      activeMeetingId = provisionalId;
      activeMeetTabId = tabId || activeMeetTabId;
      activeMeetCode = meetCode;

      if (tabId) ext.sendTabMessage(tabId, { type: "ENSURE_PANEL_VISIBLE" });

      const existingStorage = await ext.storage.get(["meetingStartTime", "meetCodeMap"]);
      const startTime = sameOngoingCall && existingStorage.meetingStartTime ? existingStorage.meetingStartTime : now;
      const meetCodeMap = existingStorage.meetCodeMap || {};

      // Write provisional session immediately so sidebar never flashes "Not in a Meeting" during Render cold start
      const initialStorage = {
        currentMeetingId: provisionalId,
        activeMeetTabId,
        activeMeetCode: meetCode,
        meetingTitle: title,
        meetingStartTime: startTime,
      };
      if (!sameOngoingCall) {
        initialStorage.transcript = [];
        initialStorage.copilot_state = null;
        cachedTranscript = [];
      }
      await ext.storage.remove("meetingDetected");
      await ext.storage.set(initialStorage);
      ext.broadcast({ type: "MEETING_STARTED", meetingId: provisionalId, title, startTime, reused: sameOngoingCall });

      // Always resolve/create canonical active UUID from backend (backend reuses active row for same meetCode)
      const finalizeStart = async (resolvedId) => {
        // Guard against meeting ending while /ingest/start was in flight
        if (!activeMeetingId || (activeMeetCode && meetCode && activeMeetCode !== meetCode)) {
          safeRespond({ success: false });
          return;
        }
        const canonicalId = resolvedId || provisionalId;
        activeMeetingId = canonicalId;
        if (meetCode) {
          meetCodeMap[meetCode] = { id: canonicalId, timestamp: startTime };
          await ext.storage.set({ meetCodeMap, currentMeetingId: canonicalId, activeMeetTabId, activeMeetCode: meetCode, meetingTitle: title, meetingStartTime: startTime });
        } else {
          await ext.storage.set({ currentMeetingId: canonicalId, activeMeetTabId, meetingTitle: title, meetingStartTime: startTime });
        }
        if (tabId) ext.sendTabMessage(tabId, { type: "UPDATE_MEETING_ID", meetingId: canonicalId });
        connectWebSocket(canonicalId);
        await syncExtensionBadge();
        ext.broadcast({ type: "MEETING_STARTED", meetingId: canonicalId, title, startTime, reused: true });
        safeRespond({ success: true, meetingId: canonicalId });
      };

      const startReq = authFetch(`${BASE}/ingest/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, attendees: [], meet_code: meetCode, google_meet_link: meetCode }),
      })
        .then((r) => {
          if (!r || !r.ok) throw new Error(`HTTP ${r?.status || 500}`);
          return r.json();
        })
        .then((data) => finalizeStart(data?.meeting_id || provisionalId))
        .catch(() => {
          const fallback = sameOngoingCall ? activeMeetingId : provisionalId;
          return finalizeStart(fallback);
        })
        .finally(() => {
          if (startInFlightPromise === startReq) startInFlightPromise = null;
        });
      startInFlightPromise = startReq;
    }).catch(() => safeRespond({ success: false }));
    return true;
  }

  if (msg.type === "ENSURE_SIDE_PANEL_OPEN") {
    const tabId = sender?.tab?.id || activeMeetTabId;
    if (tabId) ext.sendTabMessage(tabId, { type: "ENSURE_PANEL_VISIBLE" });
    return false;
  }

  if (msg.type === "OPEN_TAB" && typeof msg.url === "string") {
    try {
      const parsed = new URL(msg.url);
      const isAllowedProtocol = parsed.protocol === "http:" || parsed.protocol === "https:";
      const isAllowedHost = [
        "localhost",
        "127.0.0.1",
        "meetmaxxing.vercel.app",
        "meet.google.com",
      ].some((h) => parsed.hostname === h || parsed.hostname.endsWith("." + h))
        || (parsed.hostname === "github.com" && parsed.pathname.startsWith("/darshan-gowdaa/MeetMaxxing"));
      if (isAllowedProtocol && isAllowedHost) {
        ext.tabs.create({ url: msg.url });
        sendResponse({ success: true });
        return false;
      }
    } catch {}
    sendResponse({ success: false, error: "Disallowed destination URL" });
    return false;
  }

  if (msg.type === "AUDIO_CHUNK") {
    ensureRehydrated().then(() => {
      const targetMeetingId = activeMeetingId || msg.meetingId;
      if (!targetMeetingId) { sendResponse({ success: false }); return; }
      authFetch(`${BASE}/ingest/audio`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meeting_id: targetMeetingId, audio_base64: msg.base64, mime_type: msg.mimeType || "audio/webm" }),
      }).then((r) => {
        if (!r || !r.ok) throw new Error(`HTTP ${r?.status || 500}`);
        return r.json();
      }).then((data) => {
        if (data?.copilot_update && activeMeetingId === targetMeetingId) {
          pushUpdate(data.copilot_update, targetMeetingId);
        }
      }).catch(() => {});
      sendResponse({ success: true });
    });
    return true;
  }

  if (msg.type === "INGEST_CHUNK") {
    const chunk = msg.chunk;
    ext.broadcast({ type: "LIVE_CAPTION_CHUNK", chunk });

    ensureRehydrated().then(async () => {
      persistChunk(chunk);
      // Stream interim chunks to sidebar UI only; send finalized chunks to backend/Redis
      if (chunk.isFinal === false) {
        sendResponse({ success: true, interim: true });
        return;
      }
      if (startInFlightPromise && !isUuid(msg.meetingId || activeMeetingId)) {
        await Promise.race([
          startInFlightPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 2500)),
        ]);
      }
      let chunkMeetingId = activeMeetingId || msg.meetingId;
      if (!chunkMeetingId) {
        const r = await ext.storage.get(["currentMeetingId"]);
        if (r?.currentMeetingId) {
          activeMeetingId = r.currentMeetingId;
          chunkMeetingId = r.currentMeetingId;
        }
      }
      if (!chunkMeetingId) {
        sendResponse({ success: false });
        return;
      }
      const backendPayload = {
        ...chunk,
        utterance_id: chunk.utteranceId || chunk.utterance_id,
        meeting_id: chunkMeetingId,
      };
      if (ws && ws.readyState === WebSocket.OPEN && wsMeetingId === chunkMeetingId) {
        try { ws.send(JSON.stringify(backendPayload)); } catch (e) {}
        sendResponse({ success: true });
        return;
      }
      if (!ws && isUuid(chunkMeetingId)) connectWebSocket(chunkMeetingId);
      const req = authFetch(`${BASE}/ingest/transcript`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(backendPayload),
      });
      pendingTranscriptSends.add(req);
      req.finally(() => pendingTranscriptSends.delete(req));
      req
        .then((r) => sendResponse({ success: Boolean(r && r.ok) }))
        .catch(() => sendResponse({ success: false }));
    }).catch(() => sendResponse({ success: false }));
    return true;
  }

  if (msg.type === "END_MEETING" || msg.type === "REQUEST_END_MEETING") {
    withLifecycleLock(async () => {
      await ensureRehydrated();
      if (startInFlightPromise) {
        await Promise.race([
          startInFlightPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 2000)),
        ]);
      }
      const stored = await ext.storage.get(["currentMeetingId", "activeMeetCode", "activeMeetTabId"]);
      const meetingIdToEnd = activeMeetingId || msg.meetingId || stored?.currentMeetingId;
      const codeToClear = msg.meetCode || activeMeetCode || stored?.activeMeetCode || "";
      const targetTabId = activeMeetTabId || stored?.activeMeetTabId;
      const capturedMaxParticipants = msg.maxParticipants || activeMeetingMaxParticipants || 1;

      if (msg.type === "REQUEST_END_MEETING") {
        if (targetTabId) ext.sendTabMessage(targetTabId, { type: "REQUEST_END_MEETING" });
        const meetTabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
        for (const t of meetTabs || []) {
          if (t.id && t.id !== targetTabId && isMeetRoomUrl(t.url)) {
            if (codeToClear && t.url && !t.url.includes(codeToClear)) continue;
            ext.sendTabMessage(t.id, { type: "REQUEST_END_MEETING" });
          }
        }
      } else {
        // Automatic tab leave: keep session alive if another Meet tab is still actively in this same call
        const meetTabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
        for (const t of meetTabs || []) {
          if (!t.id || t.id === sender?.tab?.id || !isMeetRoomUrl(t.url)) continue;
          if (codeToClear && !t.url?.includes(codeToClear)) continue;
          const altState = await ext.sendTabMessage(t.id, { type: "GET_MEET_STATE" });
          if (altState?.inCall) {
            activeMeetTabId = t.id;
            await ext.storage.set({ activeMeetTabId });
            sendResponse({ success: true, transferred: true });
            return;
          }
        }
      }

      await drainPendingTranscriptSends();
      closeActiveWebSocket();
      activeMeetingId = null;
      activeMeetTabId = null;
      activeMeetCode = "";
      activeMeetingMaxParticipants = 1;
      wsReconnectAttempts = 0;
      cachedTranscript = [];
      await stopTabAudioCapture();
      if (transcriptFlushTimer) { clearTimeout(transcriptFlushTimer); transcriptFlushTimer = null; }
      await ext.storage.remove(STORAGE_CLEAR_KEYS);
      await clearMeetCodeMapEntry(codeToClear, meetingIdToEnd);
      await syncExtensionBadge();
      ext.broadcast({ type: "MEETING_ENDED", meetingId: meetingIdToEnd });

      if (meetingIdToEnd) {
        await queueAndEndBackendMeeting(meetingIdToEnd, {
          title: msg.title || "Google Meet",
          attendees: [],
          max_participants: capturedMaxParticipants,
        });
      }
      sendResponse({ success: true });
    }).catch(() => sendResponse({ success: false }));
    return true;
  }

  if (msg.type === "UPDATE_PARTICIPANTS") {
    activeMeetingMaxParticipants = msg.maxParticipants;
    ext.storage.set({ activeMeetingMaxParticipants });
    sendResponse({ success: true });
    return false;
  }

  if (msg.type === "START_TAB_AUDIO") {
    ensureRehydrated().then(async () => {
      let targetTabId = activeMeetTabId;
      if (!targetTabId) {
        const tabs = await ext.tabs.query({ url: "*://meet.google.com/*" });
        const roomTab = (tabs || []).find((t) => isMeetRoomUrl(t.url));
        if (roomTab?.id) {
          targetTabId = roomTab.id;
          activeMeetTabId = roomTab.id;
        }
      }
      const res = await startTabAudioCapture(targetTabId, msg.meetingId || activeMeetingId);
      sendResponse(res);
    });
    return true;
  }

  if (msg.type === "STOP_TAB_AUDIO") {
    stopTabAudioCapture().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === "MIC_ERROR") {
    tabAudioActive = false;
    ext.storage.set({ tabAudioActive: false, tabAudioPending: false });
    ext.broadcast({ type: "MIC_ERROR", message: msg.message });
    return false;
  }

  if (["FORCE_TEST_UPDATE", "ASK_SUGGESTIONS", "ASK_NEXT_QUESTION", "REQUEST_RECAP", "GENERATE_INSIGHTS"].includes(msg.type)) {
    // Need to resolve meeting id from message, memory, or local storage
    const resolveTargetId = async () => {
      await ensureRehydrated();
      if (msg.meetingId) return msg.meetingId;
      if (activeMeetingId) return activeMeetingId;
      const res = await ext.storage.get(["currentMeetingId"]);
      return res?.currentMeetingId || null;
    };

    // Flush any in-progress interim utterance on the active Meet tab before running AI insights
    const flushActiveTabCaptions = async () => {
      await ensureRehydrated();
      if (activeMeetTabId) {
        await ext.sendTabMessage(activeMeetTabId, { type: "FLUSH_CAPTIONS" });
        await new Promise((r) => setTimeout(r, 80));
      }
    };

    if (msg.type === "GENERATE_INSIGHTS") {
      (async () => {
        await flushActiveTabCaptions();
        const targetId = await resolveTargetId();
        if (!targetId) {
          sendResponse({ success: false, error: "No active meeting found" });
          return;
        }

        try {
          const [realtimeRes, recapRes] = await Promise.all([
            authFetch(`${BASE}/ingest/realtime/${targetId}?force=true`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
            }),
            authFetch(`${BASE}/ingest/late-recap/${targetId}?force=true`, {
              method: "GET",
              headers: { "Content-Type": "application/json" },
            }),
          ]);

          let realtimeData = {};
          let realtimeError = "";

          if (realtimeRes && realtimeRes.ok) {
            try {
              realtimeData = await realtimeRes.json();
            } catch (e) {
              realtimeError = "AI insights could not be loaded right now. Try again shortly.";
            }
          } else if (realtimeRes) {
            try {
              const errBody = await realtimeRes.json();
              realtimeError = sanitizeErrorText(
                errBody?.detail || errBody?.error,
                friendlyHttpError(realtimeRes.status, "Unable to generate AI insights right now.")
              );
            } catch (e) {
              realtimeError = friendlyHttpError(realtimeRes.status, "Unable to generate AI insights right now.");
            }
          }

          let recapData = {};
          if (recapRes && recapRes.ok) {
            try {
              recapData = await recapRes.json();
            } catch (e) {}
          }

          if (realtimeError && (!realtimeData.suggestions || !realtimeData.suggestions.length)) {
            realtimeData.error = realtimeError;
          }

          const formattedRecap = buildRecapText(recapData, targetId);
          realtimeData.recap = formattedRecap.recap;
          if (formattedRecap.powered_by && !realtimeData.powered_by) {
            realtimeData.powered_by = formattedRecap.powered_by;
          }
          await pushUpdate(realtimeData, targetId);
          sendResponse({ success: true, data: realtimeData });
        } catch (err) {
          const errMsg = "Unable to connect to MeetMaxxing AI. Check your connection and try again.";
          await pushUpdate({ error: errMsg }, targetId);
          sendResponse({ success: false, error: errMsg, data: { error: errMsg } });
        }
      })();
      return true;
    }

    (async () => {
      await flushActiveTabCaptions();
      const targetId = await resolveTargetId();
      if (!targetId) {
        sendResponse({ success: false, error: "No active meeting found" });
        return;
      }

      if (ws?.readyState === WebSocket.OPEN && wsMeetingId === targetId) {
        try { ws.send(JSON.stringify({ type: "ping" })); } catch (e) {}
      } else if (ws?.readyState !== WebSocket.CONNECTING) {
        connectWebSocket(targetId);
      }

      const isRecap = msg.type === "REQUEST_RECAP";
      const endpoint = isRecap ? `/ingest/late-recap/${targetId}?force=true` : `/ingest/realtime/${targetId}?force=true`;
      try {
        const res = await authFetch(`${BASE}${endpoint}`, {
          method: isRecap ? "GET" : "POST",
          headers: { "Content-Type": "application/json" },
        });
        if (!res || !res.ok) {
          let errDetail = "";
          try {
            const errBody = await res?.json?.();
            errDetail = errBody?.detail || errBody?.error || "";
          } catch {}
          const friendly = sanitizeErrorText(
            errDetail,
            friendlyHttpError(res?.status || 500, "Unable to refresh AI insights right now.")
          );
          sendResponse({ success: false, error: friendly });
          return;
        }
        const data = await res.json();
        const update = isRecap ? buildRecapText(data, targetId) : data;
        await pushUpdate(update, targetId);
        sendResponse({ success: true, data: update });
      } catch (err) {
        sendResponse({ success: false, error: "Unable to reach MeetMaxxing right now. Check your connection and try again." });
      }
    })();
    return true;
  }

  if (msg.type === "GET_CONFIG") { sendResponse(MEETMAXXING_CONFIG); return false; }

  if (msg.type === "GET_APP_INFO") {
    ext.storage.get(["availableUpdate", "latestReleaseInfo", "ignoredVersion", "updateSnoozeUntil", "lastUpdateCheckAt"]).then((st) => {
      sendResponse({
        version: ext.runtime?.getManifest?.()?.version || "",
        isFx: ext.isFx,
        availableUpdate: st?.availableUpdate || null,
        latestRelease: st?.latestReleaseInfo || st?.availableUpdate || null,
        ignoredVersion: st?.ignoredVersion || "",
        updateSnoozeUntil: st?.updateSnoozeUntil || 0,
        lastUpdateCheckAt: st?.lastUpdateCheckAt || 0,
      });
    }).catch(() => {
      sendResponse({ version: ext.runtime?.getManifest?.()?.version || "", isFx: ext.isFx, availableUpdate: null });
    });
    return true;
  }

  if (msg.type === "CHECK_FOR_UPDATES") {
    checkForExtensionUpdates(Boolean(msg.force))
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false, version: ext.runtime?.getManifest?.()?.version || "", error: "Unable to check for updates right now." }));
    return true;
  }

  if (msg.type === "DISMISS_UPDATE") {
    (async () => {
      if (msg.mode === "ignore" && msg.version) {
        await ext.storage.set({ ignoredVersion: msg.version });
        await ext.storage.remove(["availableUpdate", "updateSnoozeUntil"]);
      } else {
        await ext.storage.set({ updateSnoozeUntil: Date.now() + UPDATE_SNOOZE_MS });
        await ext.storage.remove(["availableUpdate"]);
      }
      await syncExtensionBadge();
      const ver = ext.runtime?.getManifest?.()?.version || "";
      ext.broadcast({ type: "UPDATE_STATE_CHANGED", availableUpdate: null, version: ver });
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false, error: "Unable to update notification preference." }));
    return true;
  }

  if (msg.type === "MEETING_STARTED") {
    activeMeetingId = msg.meetingId;
    activeMeetTabId = sender?.tab?.id ?? null;
    ext.storage.set({ currentMeetingId: activeMeetingId, meetingTitle: msg.title });
    sendResponse({ success: true });
    return false;
  }

  return false;
});
