import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import type { TranscriptChunk, CopilotUpdate, EngineStatus, ReleaseUpdateInfo } from "../types";
import { getBaseUrlBackend, getWebUrl } from "../config";
import { toFriendlyError } from "../utils/errors";

declare const chrome: any;
declare const browser: any;
const ext = typeof chrome !== 'undefined' ? chrome : (typeof browser !== 'undefined' ? browser : null);

function isExtAlive(): boolean {
  try {
    return Boolean(ext && ext.runtime && ext.runtime.id);
  } catch {
    return false;
  }
}

function storageGet(keys: string[], cb: (res: Record<string, any>) => void): boolean {
  if (!isExtAlive() || !ext?.storage?.local) return false;
  try {
    const maybePromise = ext.storage.local.get(keys, (res: any) => {
      void ext.runtime?.lastError;
      cb(res || {});
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise.then((res: any) => cb(res || {})).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

function storageSet(data: Record<string, any>) {
  if (!isExtAlive() || !ext?.storage?.local) return;
  try {
    const maybePromise = ext.storage.local.set(data, () => {
      void ext.runtime?.lastError;
    });
    if (maybePromise && typeof maybePromise.catch === "function") maybePromise.catch(() => {});
  } catch {}
}

function storageRemove(keys: string[]) {
  if (!isExtAlive() || !ext?.storage?.local) return;
  try {
    const maybePromise = ext.storage.local.remove(keys, () => {
      void ext.runtime?.lastError;
    });
    if (maybePromise && typeof maybePromise.catch === "function") maybePromise.catch(() => {});
  } catch {}
}

const GITHUB_RELEASE_API = "https://api.github.com/repos/darshan-gowdaa/MeetMaxxing/releases/latest";
const GITHUB_RELEASES_WEB = "https://github.com/darshan-gowdaa/MeetMaxxing/releases";

function decodeJwtPayload(token: string): Record<string, any> | null {
  try {
    const part = String(token || "").split(".")[1];
    if (!part) return null;
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const json = typeof TextDecoder !== "undefined" ? new TextDecoder().decode(bytes) : bin;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function isJwtExpired(token: string): boolean {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload.exp !== "number") return false;
  return Date.now() >= payload.exp * 1000;
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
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

function sendRuntimeMessage(msg: any, cb?: (res: any) => void, timeoutMs = 12000) {
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const finish = (res: any) => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (cb) cb(res);
  };

  if (!isExtAlive() || !ext?.runtime?.sendMessage) {
    finish(null);
    return;
  }

  if (cb && timeoutMs > 0) {
    timer = setTimeout(() => finish(null), timeoutMs);
  }

  try {
    const maybePromise = ext.runtime.sendMessage(msg, (res: any) => {
      const err = ext.runtime?.lastError;
      finish(err ? null : res ?? null);
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise
        .then((res: any) => finish(res ?? null))
        .catch(() => finish(null));
    }
  } catch {
    finish(null);
  }
}

export function useCopilot() {
  const [meetingId, setMeetingId] = useState<string>("");
  const [authToken, setAuthToken] = useState<string>("");
  const [meetingTitle, setMeetingTitle] = useState<string>("Google Meet Session");
  const [isEnded, setIsEnded] = useState<boolean>(false);
  const [transcriptLines, setTranscriptLines] = useState<TranscriptChunk[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [nextQuestions, setNextQuestions] = useState<string[]>([]);
  const [recap, setRecap] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [isEnding, setIsEnding] = useState<boolean>(false);
  const [poweredBy, setPoweredBy] = useState<string>("MeetMaxxing AI (Default)");
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const lastEngineUpdatedAtRef = useRef<number>(0);
  const engineAbortRef = useRef<AbortController | null>(null);
  const [meetingStartTime, setMeetingStartTime] = useState<number>(Date.now());
  const [elapsedTime, setElapsedTime] = useState<string>("--:--");
  const [authState, setAuthState] = useState<"loading" | "authenticated" | "anonymous" | "expired">("loading");
  const [backendStarting, setBackendStarting] = useState<boolean>(false);
  const [consentGiven, setConsentGiven] = useState<boolean>(() => {
    try {
      return localStorage.getItem("mm_consent_granted") === "true";
    } catch {
      return false;
    }
  });
  const [meetingDetected, setMeetingDetected] = useState<boolean>(false);
  const [ccUnavailable, setCcUnavailable] = useState<boolean>(false);
  const [tabAudioActive, setTabAudioActive] = useState<boolean>(false);
  const [tabAudioPending, setTabAudioPending] = useState<boolean>(false);
  const [appVersion, setAppVersion] = useState<string>(() => {
    try {
      return ext?.runtime?.getManifest?.()?.version || "";
    } catch {
      return "";
    }
  });
  const [isFxBrowser, setIsFxBrowser] = useState<boolean>(() => Boolean(ext?.runtime?.getManifest?.()?.browser_specific_settings?.gecko));
  const [availableUpdate, setAvailableUpdate] = useState<ReleaseUpdateInfo | null>(null);
  const [latestRelease, setLatestRelease] = useState<ReleaseUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState<boolean>(false);
  const [updateStatusText, setUpdateStatusText] = useState<string>("");
  const updateStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCopilotStateJsonRef = useRef<string>("");
  const meetingIdRef = useRef<string>("");
  const authTokenRef = useRef<string>("");
  meetingIdRef.current = meetingId;
  authTokenRef.current = authToken;

  const userProfile = useMemo(() => {
    if (!authToken) return null;
    const payload = decodeJwtPayload(authToken);
    if (!payload) return null;
    const email = typeof payload.email === "string" ? payload.email : "";
    const meta = payload.user_metadata || {};
    const name =
      (typeof meta.name === "string" && meta.name) ||
      (typeof meta.full_name === "string" && meta.full_name) ||
      (email ? email.split("@")[0] : "");
    if (!email && !name) return null;
    return { email, name };
  }, [authToken]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!meetingId) {
        // Skip state update if already idle to prevent re-renders
        setElapsedTime((prev) => prev === "--:--" ? prev : "--:--");
        return;
      }
      if (isEnded) {
        return;
      }
      const diff = Math.floor((Date.now() - meetingStartTime) / 1000);
      if (diff < 0) return;
      const hours = Math.floor(diff / 3600);
      const mins = Math.floor((diff % 3600) / 60);
      const secs = diff % 60;
      if (hours > 0) {
        setElapsedTime(`${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
      } else {
        setElapsedTime(`${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [meetingStartTime, meetingId, isEnded]);

  const handleCopilotUpdate = (data: CopilotUpdate) => {
    if (data.meeting_id && meetingIdRef.current && data.meeting_id !== meetingIdRef.current) return;
    if (data.powered_by) setPoweredBy(data.powered_by);
    if (data.error) setErrorMessage(toFriendlyError(data.error));
    else setErrorMessage("");
    if (data.suggestions && Array.isArray(data.suggestions)) setSuggestions(data.suggestions);
    if (data.next_questions && Array.isArray(data.next_questions)) {
      setNextQuestions(data.next_questions);
    } else if (data.next_question) {
      setNextQuestions(Array.isArray(data.next_question) ? data.next_question : [String(data.next_question)]);
    }
    if (data.recap) setRecap(data.recap);
  };

  const fetchActiveEngine = useCallback(async () => {
    const token = authTokenRef.current;
    if (!token || isJwtExpired(token)) return;
    engineAbortRef.current?.abort();
    const ctrl = new AbortController();
    engineAbortRef.current = ctrl;
    try {
      const res = await fetch(`${getBaseUrlBackend()}/api/api-keys/model-preferences`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return;
      if (res.ok) {
        const data = await res.json();
        if (ctrl.signal.aborted || !data) return;
        const mode = data.mode === "manual" ? "manual" : "managed";
        const hasActiveKey = Boolean(data.has_active_key);
        const missingByokKey = Boolean(data.missing_byok_key ?? (mode === "manual" && !hasActiveKey));
        const nextLabel = data.active_label || "MeetMaxxing AI (Default)";
        const nextStatus: EngineStatus = {
          mode,
          isByok: mode === "manual",
          hasActiveKey,
          missingByokKey,
          activeLabel: nextLabel,
          resolvedProvider: data.resolved_provider || "managed",
          modelOverride: data.model_override || "",
          updatedAt: Date.now(),
        };
        setPoweredBy(nextLabel);
        setEngineStatus(nextStatus);
        storageSet({ poweredBy: nextLabel, engineStatus: nextStatus });
      } else if (res.status === 401) {
        sendRuntimeMessage({ type: "REPORT_401" });
      }
    } catch {}
  }, []);

  const normalizeForDedup = (val: string) =>
    val.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();

  const isRevisionOverlap = (oldText: string, newText: string) => {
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
  };

  const appendTranscriptChunk = (chunk: TranscriptChunk) => {
    if (!chunk || !chunk.text) return;
    const speaker = chunk.speaker || "Speaker";
    const text = chunk.text.trim();
    if (!text) return;
    const utteranceId = chunk.utteranceId || (chunk as any).utterance_id || undefined;
    const isFinal = chunk.isFinal !== undefined ? Boolean(chunk.isFinal) : true;

    setTranscriptLines((prev) => {
      const now = Date.now();
      // 1. Update matching utteranceId in place (smooth live streaming without duplicate lines)
      if (utteranceId) {
        for (let i = prev.length - 1; i >= Math.max(0, prev.length - 10); i--) {
          if (prev[i].utteranceId === utteranceId) {
            const updated = [...prev];
            updated[i] = {
              ...prev[i],
              speaker,
              text,
              isFinal,
              timestamp: now,
              source: chunk.source || prev[i].source,
            };
            return updated;
          }
        }
      }

      // 2. Fallback merge/dedup against most recent line of same speaker
      if (prev.length > 0) {
        const last = prev[prev.length - 1];
        if (last.speaker === speaker) {
          const lastNorm = normalizeForDedup(last.text);
          const newNorm = normalizeForDedup(text);
          if (text === last.text || lastNorm === newNorm) {
            const updated = [...prev];
            updated[updated.length - 1] = { ...last, utteranceId: utteranceId || last.utteranceId, isFinal: isFinal || Boolean(last.isFinal), timestamp: now };
            return updated;
          }
          if (now - (last.timestamp || 0) < 15000 && isRevisionOverlap(last.text, text)) {
            if (!last.isFinal || newNorm.startsWith(lastNorm) || newNorm.includes(lastNorm)) {
              const updated = [...prev];
              updated[updated.length - 1] = {
                ...last,
                utteranceId: utteranceId || last.utteranceId,
                text: text.length >= last.text.length || !last.isFinal ? text : last.text,
                isFinal: isFinal || Boolean(last.isFinal),
                timestamp: now,
                source: chunk.source || last.source,
              };
              return updated;
            }
          }
        }
      }
      return [...prev, { utteranceId, isFinal, speaker, text, timestamp: now, source: chunk.source }];
    });
  };

  useEffect(() => {
    const mergeTranscriptSnapshot = (prev: TranscriptChunk[], incoming: TranscriptChunk[]) => {
      if (incoming.length === 0) return prev.length === 0 ? prev : [];
      if (prev.length > incoming.length) return prev;
      if (prev.length === incoming.length) {
        const lastPrev = prev[prev.length - 1];
        const lastRes = incoming[incoming.length - 1];
        if (
          lastPrev?.text === lastRes?.text &&
          lastPrev?.speaker === lastRes?.speaker &&
          lastPrev?.timestamp === lastRes?.timestamp &&
          lastPrev?.isFinal === lastRes?.isFinal &&
          lastPrev?.utteranceId === lastRes?.utteranceId
        ) {
          return prev;
        }
      }
      return incoming;
    };

    const applyStorageSnapshot = (res: Record<string, any>) => {
      if ("authToken" in res) {
        setAuthToken(res.authToken || "");
      }
      if ("authState" in res && res.authState) {
        if (res.authToken && !isJwtExpired(res.authToken) && res.authState !== "authenticated") {
          setAuthState("authenticated");
        } else if (!res.authToken && res.authState === "authenticated") {
          setAuthState("anonymous");
        } else {
          setAuthState(res.authState);
        }
      } else if ("authToken" in res) {
        const tok = res.authToken || "";
        setAuthState(tok ? (isJwtExpired(tok) ? "expired" : "authenticated") : "anonymous");
      }

      if (res.currentMeetingId) {
        setMeetingId(res.currentMeetingId);
        setIsEnded(false);
        setMeetingDetected(false);
      } else if (meetingIdRef.current) {
        setIsEnded(true);
      }
      if ("meetingTitle" in res || "currentMeetingTitle" in res) {
        setMeetingTitle(res.meetingTitle || res.currentMeetingTitle || "Google Meet Session");
      }
      if (res.transcript && Array.isArray(res.transcript)) {
        setTranscriptLines((prev) => mergeTranscriptSnapshot(prev, res.transcript));
      }
      if (res.copilot_state) {
        const serialized = JSON.stringify(res.copilot_state);
        if (serialized !== lastCopilotStateJsonRef.current) {
          lastCopilotStateJsonRef.current = serialized;
          handleCopilotUpdate(res.copilot_state);
          if (!res.copilot_state.error && res.copilot_state.error_message) {
            setErrorMessage(toFriendlyError(res.copilot_state.error_message));
          }
        }
      } else {
        lastCopilotStateJsonRef.current = "";
      }
      if (res.poweredBy) setPoweredBy(res.poweredBy);
      if ("engineStatus" in res) setEngineStatus(res.engineStatus || null);
      if (typeof res.engineUpdatedAt === "number" && res.engineUpdatedAt > lastEngineUpdatedAtRef.current) {
        lastEngineUpdatedAtRef.current = res.engineUpdatedAt;
        fetchActiveEngine();
      }
      if (res.meetingStartTime) setMeetingStartTime(res.meetingStartTime);
      setBackendStarting(Boolean(res.backendStarting));
      if (res.mm_consent_granted !== undefined) setConsentGiven(Boolean(res.mm_consent_granted));
      if (!res.currentMeetingId && res.meetingDetected !== undefined) {
        setMeetingDetected(Boolean(res.meetingDetected));
      }
      if (res.ccUnavailable !== undefined) setCcUnavailable(Boolean(res.ccUnavailable));
      if (res.tabAudioActive !== undefined) setTabAudioActive(Boolean(res.tabAudioActive));
      if (res.tabAudioPending !== undefined) setTabAudioPending(Boolean(res.tabAudioPending));
      if (res.availableUpdate !== undefined) setAvailableUpdate(res.availableUpdate || null);
      if (res.latestReleaseInfo) setLatestRelease(res.latestReleaseInfo);
    };

    const keys = [
      "transcript",
      "copilot_state",
      "currentMeetingId",
      "currentMeetingTitle",
      "meetingTitle",
      "poweredBy",
      "engineStatus",
      "engineUpdatedAt",
      "meetingStartTime",
      "authToken",
      "authState",
      "backendStarting",
      "mm_consent_granted",
      "meetingDetected",
      "ccUnavailable",
      "tabAudioActive",
      "tabAudioPending",
      "availableUpdate",
      "latestReleaseInfo",
    ];

    const alive = storageGet(keys, (res: any) => {
      applyStorageSnapshot(res);
      if (!res.currentMeetingId) {
        sendRuntimeMessage({ type: "SYNC_MEETING_STATE" });
      }
    });

    if (!alive) {
      setAuthState("anonymous");
      setErrorMessage("Extension updated — reload this Google Meet tab to reconnect.");
    } else {
      sendRuntimeMessage({ type: "GET_APP_INFO" }, (info: any) => {
        if (info?.version) setAppVersion(info.version);
        if (typeof info?.isFx === "boolean") setIsFxBrowser(info.isFx);
        if (info?.availableUpdate !== undefined) setAvailableUpdate(info.availableUpdate || null);
        if (info?.latestRelease) setLatestRelease(info.latestRelease);
      });
    }

    const messageListener = (msg: any) => {
      if (!msg || !msg.type) return;
      if (msg.type === "LIVE_CAPTION_CHUNK" && msg.chunk) appendTranscriptChunk(msg.chunk);
      else if (msg.type === "COPILOT_UPDATE" && msg.data) handleCopilotUpdate(msg.data);
      else if (msg.type === "AUTH_STATE_CHANGED") {
        if (msg.state) setAuthState(msg.state);
        if (msg.state === "anonymous" || msg.state === "expired") {
          setAuthToken("");
          if (msg.state === "anonymous") {
            setMeetingId("");
            setIsEnded(false);
            setMeetingDetected(false);
            setTranscriptLines([]);
            setSuggestions([]);
            setNextQuestions([]);
            setRecap("");
            setErrorMessage("");
          }
        }
      } else if (msg.type === "BACKEND_STARTING") {
        setBackendStarting(true);
      } else if (msg.type === "BACKEND_READY") {
        setBackendStarting(false);
      } else if (msg.type === "CONSENT_GRANTED") {
        setConsentGiven(true);
        try { localStorage.setItem("mm_consent_granted", "true"); } catch {}
      } else if (msg.type === "MEETING_STARTED") {
        setIsEnded(false);
        setMeetingDetected(false);
        if (msg.meetingId) setMeetingId(msg.meetingId);
        if (msg.title) setMeetingTitle(msg.title);
        if (msg.startTime) setMeetingStartTime(msg.startTime);
        if (!msg.reused) {
          setTranscriptLines([]);
          setSuggestions([]);
          setNextQuestions([]);
          setRecap("");
        }
      } else if (msg.type === "MEETING_ENDED") {
        setIsEnded(true);
        setIsEnding(false);
        setIsProcessing(false);
        setMeetingDetected(false);
      } else if (msg.type === "MIC_ERROR") {
        setErrorMessage(
          toFriendlyError(
            msg.message,
            "Tab audio capture failed. Check browser permissions and try again."
          )
        );
      } else if (msg.type === "ENGINE_UPDATED") {
        if (msg.engineStatus) setEngineStatus(msg.engineStatus);
        if (msg.poweredBy) setPoweredBy(msg.poweredBy);
      } else if (msg.type === "UPDATE_STATE_CHANGED") {
        if (msg.version) setAppVersion(msg.version);
        setAvailableUpdate(msg.availableUpdate || null);
        if (msg.latestRelease) setLatestRelease(msg.latestRelease);
      }
    };

    const storageListener = (changes: any, area: string) => {
      if (area !== "local") return;
      if (changes.transcript && Array.isArray(changes.transcript.newValue)) {
        setTranscriptLines((prev) => mergeTranscriptSnapshot(prev, changes.transcript.newValue));
      }
      if (changes.copilot_state?.newValue) {
        const serialized = JSON.stringify(changes.copilot_state.newValue);
        if (serialized !== lastCopilotStateJsonRef.current) {
          lastCopilotStateJsonRef.current = serialized;
          handleCopilotUpdate(changes.copilot_state.newValue);
        }
      }
      if (changes.currentMeetingId) {
        if (!changes.currentMeetingId.newValue && changes.currentMeetingId.oldValue) {
          if (authTokenRef.current) setIsEnded(true);
          else setMeetingId("");
        } else if (changes.currentMeetingId.newValue) {
          if (changes.currentMeetingId.oldValue && changes.currentMeetingId.oldValue !== changes.currentMeetingId.newValue) {
            setTranscriptLines([]);
            setSuggestions([]);
            setNextQuestions([]);
            setRecap("");
            setErrorMessage("");
          }
          setIsEnded(false);
          setMeetingDetected(false);
          setMeetingId(changes.currentMeetingId.newValue);
        }
      }
      if (changes.meetingTitle) {
        setMeetingTitle(changes.meetingTitle.newValue || "Google Meet Session");
      }
      if (changes.meetingStartTime?.newValue) setMeetingStartTime(changes.meetingStartTime.newValue);
      if ("authToken" in changes) {
        const nextTok = changes.authToken.newValue || "";
        setAuthToken(nextTok);
        if (nextTok && !isJwtExpired(nextTok)) {
          setAuthState("authenticated");
        }
      }
      if (changes.authState?.newValue) setAuthState(changes.authState.newValue);
      if (changes.backendStarting) setBackendStarting(!!changes.backendStarting.newValue);
      if (changes.poweredBy?.newValue) setPoweredBy(changes.poweredBy.newValue);
      if (changes.engineStatus) setEngineStatus(changes.engineStatus.newValue || null);
      if (changes.engineUpdatedAt?.newValue) {
        lastEngineUpdatedAtRef.current = changes.engineUpdatedAt.newValue;
        fetchActiveEngine();
      }
      if (changes.mm_consent_granted) setConsentGiven(Boolean(changes.mm_consent_granted.newValue));
      if (changes.meetingDetected) setMeetingDetected(Boolean(changes.meetingDetected.newValue));
      if (changes.ccUnavailable !== undefined) setCcUnavailable(Boolean(changes.ccUnavailable.newValue));
      if (changes.tabAudioActive !== undefined) {
        const active = Boolean(changes.tabAudioActive.newValue);
        setTabAudioActive(active);
        if (active) {
          setErrorMessage((prev) => (prev.includes("toolbar icon") ? "" : prev));
        }
      }
      if (changes.tabAudioPending !== undefined) setTabAudioPending(Boolean(changes.tabAudioPending.newValue));
      if (changes.availableUpdate !== undefined) setAvailableUpdate(changes.availableUpdate.newValue || null);
      if (changes.latestReleaseInfo !== undefined) setLatestRelease(changes.latestReleaseInfo.newValue || null);
    };

    try {
      if (isExtAlive() && ext?.runtime?.onMessage) ext.runtime.onMessage.addListener(messageListener);
      if (isExtAlive() && ext?.storage?.onChanged) ext.storage.onChanged.addListener(storageListener);
    } catch {}

    // Fallback: Poll storage while visible because Chrome can throttle onChanged/onMessage in web-accessible iframes
    const syncFromStorage = () => {
      if (!isExtAlive()) return false;
      return storageGet(keys, applyStorageSnapshot);
    };

    const pollInterval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!syncFromStorage()) clearInterval(pollInterval);
    }, 2000);

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) syncFromStorage();
    };
    const onWindowFocus = () => syncFromStorage();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onWindowFocus);
    }

    return () => {
      try {
        if (isExtAlive() && ext?.runtime?.onMessage) ext.runtime.onMessage.removeListener(messageListener);
        if (isExtAlive() && ext?.storage?.onChanged) ext.storage.onChanged.removeListener(storageListener);
      } catch {}
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onWindowFocus);
      }
      clearInterval(pollInterval);
    };
  }, [fetchActiveEngine]);

  // Ping Render server on extension mount and check lightly on visibility focus
  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let isMounted = true;

    const wakeAndCheck = async () => {
      try {
        sendRuntimeMessage({ type: "WAKE_SERVER" });
        const res = await fetch(`${getBaseUrlBackend()}/health`, { cache: "no-store" });
        if (res.ok) {
          if (isMounted) {
            setBackendStarting(false);
            storageRemove(["backendStarting"]);
          }
        } else if (isMounted) {
          setBackendStarting(true);
        }
      } catch {
        if (isMounted) setBackendStarting(true);
      }
    };

    wakeAndCheck();
    pollTimer = setInterval(wakeAndCheck, 60000);

    return () => {
      isMounted = false;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, []);

  // Proactively fetch active model preferences when authenticated or tab regains focus
  useEffect(() => {
    if (!authToken) {
      setEngineStatus(null);
      return;
    }
    fetchActiveEngine();
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchActiveEngine();
    };
    const onFocus = () => fetchActiveEngine();
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      engineAbortRef.current?.abort();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [authToken, fetchActiveEngine]);

  const triggerAction = useCallback(async (actionType: string) => {
    const isEndAction = actionType === "REQUEST_END_MEETING" || actionType === "END_MEETING";
    if (isEndAction) {
      setIsEnding(true);
    } else {
      setIsProcessing(true);
    }

    // Allow enough headroom for Render free-tier cold start + LLM completion
    const safetyTimer = setTimeout(() => {
      if (isEndAction) setIsEnding(false);
      else setIsProcessing(false);
    }, 65000);

    try {
      if (isExtAlive() && ext?.runtime?.sendMessage) {
        sendRuntimeMessage(
          { type: actionType, meetingId },
          (res: any) => {
            clearTimeout(safetyTimer);
            if (isEndAction) {
              setIsEnding(false);
            } else {
              setIsProcessing(false);
              if (!res) {
                setErrorMessage("Extension did not respond in time. Try refreshing the Google Meet tab.");
                return;
              }
              if (res?.error) {
                setErrorMessage(toFriendlyError(res.error));
              }
              if (res?.data) {
                handleCopilotUpdate(res.data);
              }
            }
          },
          65000
        );
      } else {
        clearTimeout(safetyTimer);
        if (isEndAction) setIsEnding(false);
        else setIsProcessing(false);
      }
    } catch {
      clearTimeout(safetyTimer);
      if (isEndAction) setIsEnding(false);
      else setIsProcessing(false);
    }
  }, [meetingId]);

  const grantConsent = () => {
    setConsentGiven(true);
    try { localStorage.setItem("mm_consent_granted", "true"); } catch {}
    storageSet({ mm_consent_granted: true });
    sendRuntimeMessage({ type: "GRANT_CONSENT" });
  };

  const toggleTabAudio = () => {
    const type = tabAudioActive ? "STOP_TAB_AUDIO" : "START_TAB_AUDIO";
    sendRuntimeMessage({ type, meetingId }, (res: any) => {
      if (res?.ok) {
        setTabAudioActive(!tabAudioActive);
        setTabAudioPending(false);
      } else if (res?.needsToolbarClick) {
        setTabAudioPending(true);
        setErrorMessage("Click the MeetMaxxing toolbar icon once while on Google Meet to allow Tab Audio capture.");
      } else if (res?.error) {
        setErrorMessage(toFriendlyError(res.error));
      }
    });
  };

  const clearTranscript = () => {
    setTranscriptLines([]);
    storageSet({ transcript: [] });
  };

  const enableCaptions = () => {
    sendRuntimeMessage({ type: "ENABLE_CAPTIONS" });
  };

  const clearError = () => setErrorMessage("");

  const resetMeeting = () => {
    setMeetingId("");
    setIsEnded(false);
    setTranscriptLines([]);
    setSuggestions([]);
    setNextQuestions([]);
    setRecap("");
    setMeetingTitle("");
  };

  const setTimedUpdateStatus = (text: string) => {
    if (updateStatusTimerRef.current) {
      clearTimeout(updateStatusTimerRef.current);
      updateStatusTimerRef.current = null;
    }
    setUpdateStatusText(text);
    if (text) {
      updateStatusTimerRef.current = setTimeout(() => {
        setUpdateStatusText("");
        updateStatusTimerRef.current = null;
      }, 6000);
    }
  };

  const fetchUpdateFallback = async (currentVer: string): Promise<any> => {
    try {
      const res = await fetch(GITHUB_RELEASE_API, {
        headers: { Accept: "application/vnd.github+json" },
        cache: "no-store",
      });
      if (!res.ok) {
        return {
          ok: false,
          version: currentVer,
          error: res.status === 403 || res.status === 429 ? "Rate limited" : "Update check unavailable",
        };
      }
      const json = await res.json();
      const rawTag = String(json?.tag_name || "").trim();
      const version = rawTag.replace(/^v/i, "");
      const assets = Array.isArray(json?.assets) ? json.assets : [];
      const preferredRe = isFxBrowser ? /firefox.*\.zip$/i : /chrome.*\.zip$/i;
      const preferred = assets.find((a: any) => preferredRe.test(a?.name || "") && a?.browser_download_url);
      const releasePayload: ReleaseUpdateInfo = {
        version,
        tagName: rawTag || `v${version}`,
        name: json?.name || rawTag || `v${version}`,
        body: json?.body || "",
        publishedAt: json?.published_at || "",
        releaseUrl: json?.html_url || GITHUB_RELEASES_WEB,
        downloadUrl: preferred?.browser_download_url || json?.html_url || GITHUB_RELEASES_WEB,
        currentVersion: currentVer,
      };
      if (version && currentVer && compareSemver(version, currentVer) > 0) {
        return { ok: true, upToDate: false, version: currentVer, availableUpdate: releasePayload, latestRelease: releasePayload };
      }
      return { ok: true, upToDate: true, version: currentVer, availableUpdate: null, latestRelease: releasePayload };
    } catch {
      return { ok: false, version: currentVer, error: "Unable to check for updates right now." };
    }
  };

  const checkForUpdates = (force = true, onFound?: () => void) => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setTimedUpdateStatus("");

    const handleResult = (res: any) => {
      setCheckingUpdate(false);
      if (res?.version) setAppVersion(res.version);
      if (res?.latestRelease) setLatestRelease(res.latestRelease);

      if (res?.availableUpdate) {
        setAvailableUpdate(res.availableUpdate);
        setTimedUpdateStatus("");
        onFound?.();
      } else if (res?.upToDate) {
        setAvailableUpdate(null);
        setTimedUpdateStatus(`Up to date${res?.version ? ` · v${res.version}` : ""}`);
      } else if (res?.suppressed && res?.latestVersion) {
        setAvailableUpdate(null);
        setTimedUpdateStatus(`v${res.latestVersion} skipped`);
      } else {
        setTimedUpdateStatus(res?.error ? "Check failed" : "Check unavailable");
      }
    };

    sendRuntimeMessage({ type: "CHECK_FOR_UPDATES", force }, async (res: any) => {
      if (res && typeof res === "object") {
        handleResult(res);
        return;
      }
      // Fallback directly to GitHub API when worker is sleeping or extension context reloaded
      const manifestVer = appVersion || (() => {
        try { return ext?.runtime?.getManifest?.()?.version || "0.0.0"; } catch { return "0.0.0"; }
      })();
      const fallback = await fetchUpdateFallback(manifestVer);
      handleResult(fallback);
    }, 10000);
  };

  const dismissUpdate = (mode: "snooze" | "ignore", version?: string) => {
    const targetVer = version || availableUpdate?.version;
    setAvailableUpdate(null);
    sendRuntimeMessage({ type: "DISMISS_UPDATE", mode, version: targetVer });
  };

  const downloadUpdate = (url: string) => {
    if (!url) return;
    openUrl(url);
  };

  const openUrl = useCallback((urlOrPath: string) => {
    const targetUrl = urlOrPath.startsWith("http")
      ? urlOrPath
      : `${getWebUrl()}${urlOrPath.startsWith("/") ? "" : "/"}${urlOrPath}`;
    if (isExtAlive() && ext?.runtime?.sendMessage) {
      sendRuntimeMessage({ type: "OPEN_TAB", url: targetUrl }, (res: any) => {
        if (!res?.success) window.open(targetUrl, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(targetUrl, "_blank", "noopener,noreferrer");
    }
  }, []);

  const signOut = useCallback(async () => {
    setAuthToken("");
    setAuthState("anonymous");
    setMeetingId("");
    setIsEnded(false);
    setMeetingDetected(false);
    setTranscriptLines([]);
    setSuggestions([]);
    setNextQuestions([]);
    setRecap("");
    setErrorMessage("");
    setEngineStatus(null);
    setPoweredBy("MeetMaxxing AI (Default)");
    setMeetingTitle("Google Meet Session");
    await new Promise<void>((resolve) => {
      sendRuntimeMessage({ type: "SIGN_OUT" }, () => resolve(), 3000);
    });
    storageRemove(["authToken", "authRefreshToken", "currentMeetingId", "meetingTitle", "engineStatus", "engineUpdatedAt", "poweredBy"]);
    storageSet({ authState: "anonymous" });
  }, []);

  const setManualToken = useCallback(
    async (rawToken: string): Promise<{ ok: boolean; error?: string }> => {
      const clean = String(rawToken || "").trim().replace(/^Bearer\s+/i, "");
      if (clean.split(".").length !== 3) {
        return { ok: false, error: "Invalid access token format. Copy the full token from the web page." };
      }
      if (isJwtExpired(clean)) {
        return { ok: false, error: "This token is already expired. Sign in again to generate a fresh one." };
      }
      const res = await new Promise<any>((resolve) => {
        sendRuntimeMessage({ type: "AUTH_TOKEN_UPDATED", token: clean }, resolve, 5000);
      });
      if (!res?.ok) {
        storageSet({ authToken: clean, authState: "authenticated" });
      }
      setAuthToken(clean);
      setAuthState("authenticated");
      return { ok: true };
    },
    []
  );

  const refreshAuthSession = useCallback(async (): Promise<{ ok: boolean; state?: string }> => {
    const res = await new Promise<any>((resolve) => {
      sendRuntimeMessage({ type: "REFRESH_AUTH" }, resolve, 6000);
    });
    if (res?.ok) {
      storageGet(["authToken", "authState"], (st) => {
        if (st?.authToken) setAuthToken(st.authToken);
        setAuthState(st?.authState || "authenticated");
      });
    } else if (res?.state) {
      setAuthState(res.state);
    }
    return { ok: Boolean(res?.ok), state: res?.state };
  }, []);

  const syncMeetingState = useCallback(async () => {
    await new Promise<void>((resolve) => {
      sendRuntimeMessage({ type: "SYNC_MEETING_STATE" }, () => resolve(), 5000);
    });
  }, []);

  return {
    authToken,
    authState,
    userProfile,
    backendStarting,
    meetingId,
    meetingTitle,
    isEnded,
    transcriptLines,
    suggestions,
    nextQuestions,
    recap,
    errorMessage,
    isProcessing,
    isEnding,
    poweredBy,
    engineStatus,
    elapsedTime,
    consentGiven,
    meetingDetected,
    ccUnavailable,
    tabAudioActive,
    tabAudioPending,
    appVersion,
    isFxBrowser,
    availableUpdate,
    latestRelease,
    checkingUpdate,
    updateStatusText,
    grantConsent,
    toggleTabAudio,
    triggerAction,
    clearTranscript,
    enableCaptions,
    clearError,
    resetMeeting,
    checkForUpdates,
    dismissUpdate,
    downloadUpdate,
    openUrl,
    signOut,
    setManualToken,
    refreshAuthSession,
    syncMeetingState,
  };
}
