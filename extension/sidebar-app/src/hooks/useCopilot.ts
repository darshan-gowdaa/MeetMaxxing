import { useState, useEffect, useRef } from "react";
import type { TranscriptChunk, CopilotUpdate, ReleaseUpdateInfo } from "../types";
import { getBaseUrlBackend } from "../config";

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

function sendRuntimeMessage(msg: any, cb?: (res: any) => void) {
  if (!isExtAlive() || !ext?.runtime?.sendMessage) return;
  try {
    const maybePromise = ext.runtime.sendMessage(msg, (res: any) => {
      void ext.runtime?.lastError;
      if (cb) cb(res);
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise.then((res: any) => cb && cb(res)).catch(() => cb && cb(null));
    }
  } catch {}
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
  const [appVersion, setAppVersion] = useState<string>("");
  const [isFxBrowser, setIsFxBrowser] = useState<boolean>(false);
  const [availableUpdate, setAvailableUpdate] = useState<ReleaseUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState<boolean>(false);
  const [updateStatusText, setUpdateStatusText] = useState<string>("");
  const lastCopilotStateJsonRef = useRef<string>("");
  const meetingIdRef = useRef<string>("");
  meetingIdRef.current = meetingId;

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
    if (data.powered_by) setPoweredBy(data.powered_by);
    if (data.error) setErrorMessage(data.error);
    else setErrorMessage("");
    if (data.suggestions && Array.isArray(data.suggestions)) setSuggestions(data.suggestions);
    if (data.next_questions && Array.isArray(data.next_questions)) {
      setNextQuestions(data.next_questions);
    } else if (data.next_question) {
      setNextQuestions(Array.isArray(data.next_question) ? data.next_question : [String(data.next_question)]);
    }
    if (data.recap) setRecap(data.recap);
  };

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
    storageGet(["transcript", "copilot_state", "currentMeetingId", "currentMeetingTitle", "meetingTitle", "poweredBy", "meetingStartTime", "authToken", "authState", "backendStarting", "mm_consent_granted", "meetingDetected", "ccUnavailable", "tabAudioActive", "tabAudioPending", "availableUpdate"], (res: any) => {
      if (res.authToken) setAuthToken(res.authToken);
      if (res.currentMeetingId) setMeetingId(res.currentMeetingId);
      if (res.meetingTitle || res.currentMeetingTitle) setMeetingTitle(res.meetingTitle || res.currentMeetingTitle);
      if (res.transcript && Array.isArray(res.transcript)) setTranscriptLines(res.transcript);
      if (res.poweredBy) setPoweredBy(res.poweredBy);
      if (res.meetingStartTime) setMeetingStartTime(res.meetingStartTime);
      if (res.copilot_state) {
        lastCopilotStateJsonRef.current = JSON.stringify(res.copilot_state);
        handleCopilotUpdate(res.copilot_state);
      }
      if (res.authState) setAuthState(res.authState);
      if (res.backendStarting) setBackendStarting(true);
      if (res.mm_consent_granted !== undefined) setConsentGiven(Boolean(res.mm_consent_granted));
      if (!res.currentMeetingId && res.meetingDetected !== undefined) setMeetingDetected(Boolean(res.meetingDetected));
      if (res.ccUnavailable !== undefined) setCcUnavailable(Boolean(res.ccUnavailable));
      if (res.tabAudioActive !== undefined) setTabAudioActive(Boolean(res.tabAudioActive));
      if (res.tabAudioPending !== undefined) setTabAudioPending(Boolean(res.tabAudioPending));
      if (res.availableUpdate) setAvailableUpdate(res.availableUpdate);
      if (!res.currentMeetingId) {
        sendRuntimeMessage({ type: "SYNC_MEETING_STATE" });
      }
    });

    sendRuntimeMessage({ type: "GET_APP_INFO" }, (info: any) => {
      if (info?.version) setAppVersion(info.version);
      if (typeof info?.isFx === "boolean") setIsFxBrowser(info.isFx);
      if (info?.availableUpdate !== undefined) setAvailableUpdate(info.availableUpdate || null);
    });

    const messageListener = (msg: any) => {
      if (!msg || !msg.type) return;
      if (msg.type === "LIVE_CAPTION_CHUNK" && msg.chunk) appendTranscriptChunk(msg.chunk);
      else if (msg.type === "COPILOT_UPDATE" && msg.data) handleCopilotUpdate(msg.data);
      else if (msg.type === "AUTH_STATE_CHANGED") {
        if (msg.state) setAuthState(msg.state);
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
        setMeetingDetected(false);
      } else if (msg.type === "MIC_ERROR") {
        setErrorMessage("Tab audio capture failed (Mic permission missing or blocked). Please allow it in Chrome Settings.");
      } else if (msg.type === "UPDATE_STATE_CHANGED") {
        if (msg.version) setAppVersion(msg.version);
        setAvailableUpdate(msg.availableUpdate || null);
      }
    };

    const storageListener = (changes: any, area: string) => {
      if (area === "local") {
        if (changes.transcript && Array.isArray(changes.transcript.newValue)) setTranscriptLines(changes.transcript.newValue);
        if (changes.currentMeetingId) {
          if (!changes.currentMeetingId.newValue && changes.currentMeetingId.oldValue) setIsEnded(true);
          else if (changes.currentMeetingId.newValue) {
            setIsEnded(false);
            setMeetingDetected(false);
            setMeetingId(changes.currentMeetingId.newValue);
          }
        }
        if (changes.meetingTitle?.newValue) setMeetingTitle(changes.meetingTitle.newValue);
        if (changes.meetingStartTime?.newValue) setMeetingStartTime(changes.meetingStartTime.newValue);
        if (changes.authToken?.newValue) setAuthToken(changes.authToken.newValue);
        if (changes.authState?.newValue) setAuthState(changes.authState.newValue);
        if (changes.backendStarting) setBackendStarting(!!changes.backendStarting.newValue);
        if (changes.poweredBy?.newValue) setPoweredBy(changes.poweredBy.newValue);
        if (changes.mm_consent_granted) setConsentGiven(Boolean(changes.mm_consent_granted.newValue));
        if (changes.meetingDetected) setMeetingDetected(Boolean(changes.meetingDetected.newValue));
        if (changes.ccUnavailable !== undefined) setCcUnavailable(Boolean(changes.ccUnavailable.newValue));
        if (changes.tabAudioActive !== undefined) setTabAudioActive(Boolean(changes.tabAudioActive.newValue));
        if (changes.tabAudioPending !== undefined) setTabAudioPending(Boolean(changes.tabAudioPending.newValue));
        if (changes.availableUpdate !== undefined) setAvailableUpdate(changes.availableUpdate.newValue || null);
      }
    };

    try {
      if (isExtAlive() && ext?.runtime?.onMessage) ext.runtime.onMessage.addListener(messageListener);
      if (isExtAlive() && ext?.storage?.onChanged) ext.storage.onChanged.addListener(storageListener);
    } catch {}

    // Fallback: Poll storage while visible because Chrome can throttle onChanged/onMessage in web-accessible iframes
    const syncFromStorage = () => {
      if (!isExtAlive()) return false;
      return storageGet(["transcript", "copilot_state", "currentMeetingId", "meetingTitle", "authToken", "authState", "backendStarting", "poweredBy", "mm_consent_granted", "meetingDetected", "ccUnavailable", "tabAudioActive", "tabAudioPending", "availableUpdate"], (res: any) => {
        if (res.transcript && Array.isArray(res.transcript)) {
          setTranscriptLines(prev => {
            if (prev.length === res.transcript.length) {
              if (prev.length === 0) return prev;
              const lastPrev = prev[prev.length - 1];
              const lastRes = res.transcript[res.transcript.length - 1];
              if (lastPrev?.text === lastRes?.text && lastPrev?.speaker === lastRes?.speaker && lastPrev?.timestamp === lastRes?.timestamp && lastPrev?.isFinal === lastRes?.isFinal && lastPrev?.utteranceId === lastRes?.utteranceId) {
                return prev;
              }
            }
            return res.transcript;
          });
        }
        if (res.copilot_state) {
          const serialized = JSON.stringify(res.copilot_state);
          if (serialized !== lastCopilotStateJsonRef.current) {
            lastCopilotStateJsonRef.current = serialized;
            if (res.copilot_state.suggestions && Array.isArray(res.copilot_state.suggestions)) {
              setSuggestions(res.copilot_state.suggestions);
            }
            if (res.copilot_state.next_questions && Array.isArray(res.copilot_state.next_questions)) {
              setNextQuestions(res.copilot_state.next_questions);
            } else if (res.copilot_state.next_question) {
              setNextQuestions(Array.isArray(res.copilot_state.next_question) ? res.copilot_state.next_question : [String(res.copilot_state.next_question)]);
            }
            if (res.copilot_state.recap) setRecap(res.copilot_state.recap);
            if (res.copilot_state.error || res.copilot_state.error_message) {
              setErrorMessage(res.copilot_state.error || res.copilot_state.error_message);
            } else {
              setErrorMessage("");
            }
          }
        } else {
          lastCopilotStateJsonRef.current = "";
        }
        if (res.currentMeetingId) {
          setMeetingId(res.currentMeetingId);
          setIsEnded(false);
          setMeetingDetected(false);
        } else if (meetingIdRef.current) {
          setIsEnded(true);
        }
        if (res.meetingTitle) setMeetingTitle(res.meetingTitle);
        if (res.authToken !== undefined) setAuthToken(res.authToken || "");
        if (res.authState) setAuthState(res.authState);
        setBackendStarting(!!res.backendStarting);
        if (res.poweredBy) setPoweredBy(res.poweredBy);
        if (res.mm_consent_granted !== undefined) setConsentGiven(Boolean(res.mm_consent_granted));
        if (!res.currentMeetingId && res.meetingDetected !== undefined) {
          setMeetingDetected(Boolean(res.meetingDetected));
        }
        if (res.ccUnavailable !== undefined) setCcUnavailable(Boolean(res.ccUnavailable));
        if (res.tabAudioActive !== undefined) setTabAudioActive(Boolean(res.tabAudioActive));
        if (res.tabAudioPending !== undefined) setTabAudioPending(Boolean(res.tabAudioPending));
        if (res.availableUpdate !== undefined) setAvailableUpdate(res.availableUpdate || null);
      });
    };

    const pollInterval = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (!syncFromStorage()) clearInterval(pollInterval);
    }, 2000);

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) syncFromStorage();
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      try {
        if (isExtAlive() && ext?.runtime?.onMessage) ext.runtime.onMessage.removeListener(messageListener);
        if (isExtAlive() && ext?.storage?.onChanged) ext.storage.onChanged.removeListener(storageListener);
      } catch {}
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      clearInterval(pollInterval);
    };
  }, []);

  // Ping Render server on extension mount to wake if idle/sleeping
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
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        } else {
          if (isMounted) setBackendStarting(true);
        }
      } catch {
        if (isMounted) setBackendStarting(true);
      }
    };

    wakeAndCheck();
    pollTimer = setInterval(wakeAndCheck, 30000);

    return () => {
      isMounted = false;
      if (pollTimer) clearInterval(pollTimer);
    };
  }, []);

  // Proactively fetch active model preferences when authenticated
  useEffect(() => {
    if (!authToken) return;
    let isMounted = true;
    const fetchActiveEngine = async () => {
      try {
        const res = await fetch(`${getBaseUrlBackend()}/api/api-keys/model-preferences`, {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (res.ok && isMounted) {
          const data = await res.json();
          if (data && data.active_label) {
            setPoweredBy(data.active_label);
            if (ext && ext.storage?.local) {
              ext.storage.local.set({ poweredBy: data.active_label });
            }
          }
        }
      } catch {}
    };
    fetchActiveEngine();
    return () => { isMounted = false; };
  }, [authToken]);

  const triggerAction = async (actionType: string) => {
    const isEndAction = actionType === "REQUEST_END_MEETING" || actionType === "END_MEETING";
    if (isEndAction) {
      setIsEnding(true);
    } else {
      setIsProcessing(true);
    }

    // Safety timeout in case background script loses connection
    const safetyTimer = setTimeout(() => {
      if (isEndAction) setIsEnding(false);
      else setIsProcessing(false);
    }, 25000);

    try {
      if (isExtAlive() && ext?.runtime?.sendMessage) {
        sendRuntimeMessage({ type: actionType, meetingId }, (res: any) => {
          clearTimeout(safetyTimer);
          if (isEndAction) {
            setIsEnding(false);
          } else {
            setIsProcessing(false);
            if (res?.error) {
              setErrorMessage(res.error);
            }
            if (res?.data) {
              handleCopilotUpdate(res.data);
            }
          }
        });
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
  };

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
        setErrorMessage(res.error);
      }
    });
  };

  const clearTranscript = () => {
    setTranscriptLines([]);
    storageSet({ transcript: [] });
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

  const checkForUpdates = (force = true, onFound?: () => void) => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateStatusText("");
    sendRuntimeMessage({ type: "CHECK_FOR_UPDATES", force }, (res: any) => {
      setCheckingUpdate(false);
      if (res?.version) setAppVersion(res.version);
      if (res?.availableUpdate) {
        setAvailableUpdate(res.availableUpdate);
        onFound?.();
      } else if (res?.upToDate) {
        setAvailableUpdate(null);
        setUpdateStatusText("Up to date");
        setTimeout(() => setUpdateStatusText(""), 4000);
      } else if (res?.error) {
        setUpdateStatusText("Check failed");
        setTimeout(() => setUpdateStatusText(""), 4000);
      }
    });
  };

  const dismissUpdate = (mode: "snooze" | "ignore", version?: string) => {
    const targetVer = version || availableUpdate?.version;
    setAvailableUpdate(null);
    sendRuntimeMessage({ type: "DISMISS_UPDATE", mode, version: targetVer });
  };

  const downloadUpdate = (url: string) => {
    if (!url) return;
    if (isExtAlive() && ext?.runtime?.sendMessage) {
      sendRuntimeMessage({ type: "OPEN_TAB", url }, (res: any) => {
        if (!res?.success) window.open(url, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  return {
    authToken,
    authState,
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
    elapsedTime,
    consentGiven,
    meetingDetected,
    ccUnavailable,
    tabAudioActive,
    tabAudioPending,
    appVersion,
    isFxBrowser,
    availableUpdate,
    checkingUpdate,
    updateStatusText,
    grantConsent,
    toggleTabAudio,
    triggerAction,
    clearTranscript,
    clearError,
    resetMeeting,
    checkForUpdates,
    dismissUpdate,
    downloadUpdate,
  };
}
