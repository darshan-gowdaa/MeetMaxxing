/**
 * MeetMaxxing Content Script — Orchestrator & Meeting Lifecycle
 */
(function () {
"use strict";

if (window.__mm_orchestrator_loaded) return;
window.__mm_orchestrator_loaded = true;

var meetingId = null;
var meetingStartTime = Date.now();
var maxParticipants = 1;
var isInCallSession = false;
var userStoppedSession = false;
var lastMeetCode = "";
var consecutiveLeaveChecks = 0;
var endCheckInterval = null;
var stateDetectInterval = null; // periodic re-check until in-call detected

window.meetingId = meetingId;
window.meetingStartTime = meetingStartTime;

function isElementVisible(el) {
  if (!el || el.closest?.('[aria-hidden="true"]')) return false;
  try {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    return el.getClientRects().length > 0;
  } catch (e) {
    return true;
  }
}

function queryVisible(selector) {
  for (const el of document.querySelectorAll(selector)) {
    if (isElementVisible(el)) return el;
  }
  return null;
}

function hasVisibleMaterialIcon(iconNames) {
  const set = new Set(iconNames);
  for (const btn of document.querySelectorAll('button, [role="button"]')) {
    if (!isElementVisible(btn)) continue;
    const icon = btn.querySelector('i, span.google-material-icons, span.material-symbols-outlined');
    const txt = (icon?.textContent || "").trim().toLowerCase();
    if (txt && set.has(txt)) return btn;
  }
  return null;
}

function isOnMeetRoomUrl() {
  if (!location.hostname.includes("meet.google.com")) return false;
  const path = (location.pathname || "/").trim();
  if (/^\/(landing|home|new|about|whoops|calling|getstarted|signin|login|auth|_\w*)(\/|$)/i.test(path)) {
    return false;
  }
  if (/^\/lookup\/[a-z0-9._-]+/i.test(path)) return true;
  return /^\/(?:u\/\d+\/)?[a-z]{2,5}-[a-z]{3,5}-[a-z]{2,5}(?:\/|$)/i.test(path);
}

function getMeetCodeFromLocation() {
  const match = (location.pathname || "").match(/^\/(?:u\/\d+\/)?(?:lookup\/)?([a-z0-9\-]+)/i);
  return match ? match[1] : "";
}

function hasVisibleHangupButton() {
  return Boolean(
    queryVisible(
      'button[aria-label*="leave" i], button[data-tooltip*="leave" i],' +
      'button[aria-label*="end call" i], button[data-tooltip*="end call" i],' +
      'button[aria-label*="hang up" i], button[data-tooltip*="hang up" i],' +
      'button[jsname="CQyAgc"], button.ftVzxd'
    ) || hasVisibleMaterialIcon(["call_end"])
  );
}

function isPostCallScreen() {
  if (hasVisibleHangupButton()) return false;
  if (queryVisible('[data-is-leave-page="true"], [data-call-ended="true"]')) return true;
  for (const b of document.querySelectorAll('button, a, div[role="button"]')) {
    if (!isElementVisible(b)) continue;
    const txt = (b.innerText || b.textContent || "").trim().toLowerCase();
    const aria = (b.getAttribute("aria-label") || "").trim().toLowerCase();
    if (
      txt === "rejoin" ||
      aria === "rejoin" ||
      txt === "return to home screen" ||
      aria.includes("return to home")
    ) {
      return true;
    }
  }
  for (const h of document.querySelectorAll('h1, h2, h3, .roSPhc, div[role="heading"]')) {
    if (!isElementVisible(h)) continue;
    const txt = (h.textContent || "").trim().toLowerCase();
    if (
      txt.includes("you left the meeting") ||
      txt.includes("you left the call") ||
      txt.includes("you've left the call") ||
      txt.includes("you've been removed from the meeting") ||
      txt.includes("you are no longer in the meeting") ||
      txt.includes("the meeting has ended") ||
      txt.includes("the call ended") ||
      txt.includes("everyone else has left") ||
      txt.includes("returning to home screen")
    ) {
      return true;
    }
  }
  return false;
}

function isLoginGateScreen() {
  if (hasVisibleHangupButton()) return false;
  if (queryVisible('div[data-is-prejoin="true"], div[jscontroller="H4pA6c"]')) return false;
  let hasJoinUi = false;
  let hasSignInUi = false;
  for (const b of document.querySelectorAll('button, a, div[role="button"], h1, h2, [role="heading"]')) {
    if (!isElementVisible(b)) continue;
    const txt = (b.innerText || b.textContent || "").trim().toLowerCase();
    if (
      txt === "join now" ||
      txt === "ask to join" ||
      txt === "switch here" ||
      txt.includes("ready to join")
    ) {
      hasJoinUi = true;
      break;
    }
    if (
      txt === "sign in" ||
      txt.includes("sign in to") ||
      txt.includes("use your google account") ||
      txt.includes("join a meeting")
    ) {
      hasSignInUi = true;
    }
  }
  return !hasJoinUi && hasSignInUi;
}

function isActuallyInCall() {
  if (!isOnMeetRoomUrl()) return false;
  // Visible explicit leave / post-call / sign-in gate means not in call
  if (isPostCallScreen() || isLoginGateScreen()) return false;

  // ── 1. Visible Leave / hangup button (aria-label, jsname, or language-agnostic Material icon) ──
  if (hasVisibleHangupButton()) return true;

  // ── 2. Visible call controls bottom bar paired with call controls ────────────────────────────
  const callControls = queryVisible(
    'div[role="region"][aria-label*="call controls" i],' +
    'div[jscontroller="kAPstf"], div[jscontroller="crqnQb"], div.crqnQb,' +
    '[data-call-ended="false"]'
  );
  const micOrCam = queryVisible(
    'button[aria-label*="microphone" i], button[aria-label*="camera" i],' +
    'button[data-tooltip*="microphone" i], button[data-tooltip*="camera" i]'
  ) || hasVisibleMaterialIcon(["mic", "mic_off", "videocam", "videocam_off"]);
  const visibleCallOnly = queryVisible(
    'button[aria-label*="caption" i], button[aria-label*="hand" i],' +
    'button[aria-label*="chat" i], button[aria-label*="people" i],' +
    'button[data-tooltip*="caption" i], button[data-tooltip*="hand" i],' +
    'button[jsname="r8qRAd"], button[jsname="A5il2e"]'
  ) || hasVisibleMaterialIcon(["closed_caption", "closed_caption_off", "front_hand", "back_hand", "present_to_all"]);
  if (callControls && (micOrCam || visibleCallOnly)) return true;

  // ── 3. Visible meeting timer or active participant tiles without visible prejoin lobby ──────
  if (queryVisible('[data-call-time], .r6xAKc')) return true;

  // Check if any visible lobby button/heading is present
  let hasLobbyUi = Boolean(queryVisible('div[data-is-prejoin="true"], div[jscontroller="H4pA6c"]'));
  if (!hasLobbyUi) {
    for (const b of document.querySelectorAll('button, div[role="button"]')) {
      if (!isElementVisible(b)) continue;
      const txt = (b.innerText || b.textContent || "").trim().toLowerCase();
      if (txt === "join now" || txt === "ask to join" || txt === "switch here") {
        hasLobbyUi = true;
        break;
      }
    }
  }
  if (!hasLobbyUi) {
    for (const h of document.querySelectorAll('h1, h2, h3, [role="heading"], [jsname="r4nke"]')) {
      if (!isElementVisible(h)) continue;
      const txt = (h.textContent || "").trim().toLowerCase();
      if (
        txt.includes("ready to join") ||
        txt.includes("check your audio and video") ||
        txt.includes("do you want people to see you") ||
        txt.includes("do you want people to hear you")
      ) {
        hasLobbyUi = true;
        break;
      }
    }
  }

  if (!hasLobbyUi && (visibleCallOnly || queryVisible('[data-participant-id], [data-requested-participant-id]'))) {
    return true;
  }

  return false;
}

function isPreJoinLobby() {
  if (isActuallyInCall() || isPostCallScreen() || isLoginGateScreen()) return false;
  // 1. Visible camera/mic permission dialog headings
  for (const el of document.querySelectorAll('h1, h2, h3, [role="heading"], [jsname="r4nke"]')) {
    if (!isElementVisible(el)) continue;
    const txt = (el.textContent || "").trim().toLowerCase();
    if (
      txt.includes("do you want people to see you") ||
      txt.includes("do you want people to hear you") ||
      txt.includes("allow camera") ||
      txt.includes("allow microphone")
    ) return true;
  }
  // 2. Visible standard lobby buttons
  for (const b of document.querySelectorAll('button, div[role="button"]')) {
    if (!isElementVisible(b)) continue;
    const txt = (b.innerText || b.textContent || "").trim().toLowerCase();
    if (txt === "join now" || txt === "ask to join" || txt === "join and use a phone for audio" || txt === "switch here") return true;
  }
  // 3. Visible lobby headings
  for (const h of document.querySelectorAll('h1, h2, h3, div[role="heading"]')) {
    if (!isElementVisible(h)) continue;
    const txt = (h.textContent || "").trim().toLowerCase();
    if (txt.includes("ready to join?") || txt.includes("check your audio and video") || txt.includes("getting ready")) return true;
  }
  return Boolean(queryVisible('div[data-is-prejoin="true"], div[jscontroller="H4pA6c"]'));
}

function isActuallyLeftMeeting() {
  if (isPostCallScreen()) return true;
  // Never treat pre-join or in-call states as "left meeting"
  if (isActuallyInCall() || isPreJoinLobby()) return false;
  // Only return true (left) if definitively off the Meet room URL
  return !isOnMeetRoomUrl();
}

let isStartingSession = false;

function startMeeting() {
  if (isInCallSession || isStartingSession) return;
  const meetCode = getMeetCodeFromLocation();
  if (meetCode) lastMeetCode = meetCode;

  if (!isConsentGiven()) {
    if (chrome?.runtime?.id) {
      try { chrome.storage.local.set({ meetingDetected: true, meetCode, mm_consent_granted: false }); } catch (e) {}
    }
    showConsentUI(() => startMeeting());
    return;
  }

  if (chrome?.runtime?.id) {
    try { chrome.storage.local.remove("meetingDetected"); } catch (e) {}
  }

  isStartingSession = true;
  isInCallSession = true;
  stopStatePolling();
  consecutiveLeaveChecks = 0;
  window.meetingStartTime = meetingStartTime = Date.now();
  maxParticipants = 1;
  autoEnableCC();
  injectVisibilityButton();

  let title = document.title.replace("Google Meet", "").replace(/^Meet\s*-\s*/i, "").trim();
  title = meetCode && meetCode.length >= 3 ? `Meet - ${meetCode}` : (!title ? "Meet - Live Session" : `Meet - ${title}`);

  if (!meetingId) window.meetingId = meetingId = meetCode || ("live_" + Math.random().toString(36).slice(2, 9));
  if (chrome?.runtime?.id) {
    try { chrome.storage.local.set({ currentMeetingId: meetingId, meetingTitle: title, meetCode }); } catch (e) {}
  }

  startCaptionObserver();

  safeSendMessage({ type: "START_MEETING", title, fallbackId: meetingId, meetCode }, (resp) => {
    isStartingSession = false;
    const currentCode = getMeetCodeFromLocation();
    if (!isInCallSession || (meetCode && currentCode && meetCode !== currentCode)) return;
    if (resp?.meetingId) {
      window.meetingId = meetingId = resp.meetingId;
      if (chrome?.runtime?.id) {
        try { chrome.storage.local.set({ currentMeetingId: meetingId, meetingTitle: title, meetCode }); } catch (e) {}
      }
    }
  });

  console.log("[MeetMaxxing] Meeting started:", meetingId, "(Code:", meetCode, ")");

  if (endCheckInterval) clearInterval(endCheckInterval);
  endCheckInterval = setInterval(() => {
    if (!meetingId || !isInCallSession) return;
    const pEl = document.querySelector('.uGOf1d') || document.querySelector('[jsname="Nqj9L"]');
    if (pEl?.innerText) {
      const count = parseInt(pEl.innerText, 10);
      if (!isNaN(count) && count > maxParticipants) {
        maxParticipants = count;
        safeSendMessage({ type: "UPDATE_PARTICIPANTS", maxParticipants });
      }
    }
    if (isPostCallScreen() || !isOnMeetRoomUrl()) {
      userStoppedSession = false;
      clearInterval(endCheckInterval);
      endCheckInterval = null;
      endMeeting(true);
      return;
    }
    if (isActuallyLeftMeeting()) {
      consecutiveLeaveChecks++;
      if (consecutiveLeaveChecks >= 2) {
        console.log("[MeetMaxxing] Confirmed meeting end screen.");
        clearInterval(endCheckInterval);
        endCheckInterval = null;
        endMeeting(true);
      }
    } else {
      consecutiveLeaveChecks = 0;
    }
  }, 1500);
}

function endMeeting(notifyBackground = true) {
  if (!meetingId && !isInCallSession) return;
  isStartingSession = false;
  isInCallSession = false;
  consecutiveLeaveChecks = 0;
  if (endCheckInterval) { clearInterval(endCheckInterval); endCheckInterval = null; }

  stopCaptionObserver();
  cleanupUI();
  resetConsent();

  const endingId = meetingId;
  const endingMeetCode = getMeetCodeFromLocation() || lastMeetCode;
  window.meetingId = meetingId = null;
  if (notifyBackground && endingId) {
    safeSendMessage({ type: "END_MEETING", meetingId: endingId, title: document.title, maxParticipants, meetCode: endingMeetCode });
  }
  if (chrome?.runtime?.id) {
    try { chrome.storage.local.remove(["currentMeetingId", "meetingDetected"]); } catch (e) {}
  }
  // If user stayed on the Meet room URL (e.g. post-leave screen with Rejoin button), resume polling
  if (isOnMeetRoomUrl()) {
    setTimeout(() => { if (!isInCallSession && isOnMeetRoomUrl()) startStatePolling(); }, 1500);
  } else {
    lastMeetCode = "";
  }
  console.log("[MeetMaxxing] Meeting ended cleanly.");
}

function detectMeetingState() {
  if (!isOnMeetRoomUrl() || isLoginGateScreen()) {
    stopStatePolling();
    if (isInCallSession || meetingId) endMeeting(true);
    if (typeof tryInjectPanel === "function") tryInjectPanel();
    return;
  }

  if (isPostCallScreen()) {
    userStoppedSession = false;
    if (isInCallSession || meetingId) {
      endMeeting(true);
    } else {
      resetConsent();
    }
    if (typeof tryInjectPanel === "function") tryInjectPanel();
    startStatePolling();
    return;
  }

  // Camera/mic permission screen or pre-join lobby
  if (isPreJoinLobby()) {
    console.log("[MeetMaxxing] Pre-join / permission screen active. Awaiting user entrance...");
    if (typeof tryInjectPanel === "function") tryInjectPanel();
    startStatePolling();
    return;
  }

  if (isActuallyInCall()) {
    consecutiveLeaveChecks = 0;
    if (!isInCallSession || !meetingId) {
      if (userStoppedSession) {
        stopStatePolling();
        if (typeof tryInjectPanel === "function") tryInjectPanel();
        return;
      }
      console.log("[MeetMaxxing] In-call controls active! Starting session...");
      startMeeting();
      safeSendMessage({ type: "ENSURE_SIDE_PANEL_OPEN" });
    } else {
      stopStatePolling();
      if (!isCaptionObserverActive()) startCaptionObserver();
    }
    if (typeof tryInjectPanel === "function") tryInjectPanel();
  } else {
    if (typeof tryInjectPanel === "function") tryInjectPanel();
    // On a meet room URL but state not yet detected — keep polling for the UI to render
    startStatePolling();
  }
}

// Periodic polling — detects call state when Meet SPA renders asynchronously or user waits in lobby.
function startStatePolling() {
  if (stateDetectInterval) return;
  let attempts = 0;
  stateDetectInterval = setInterval(() => {
    attempts++;
    if (!isOnMeetRoomUrl() || isInCallSession) {
      stopStatePolling();
      return;
    }
    // After 90s in lobby, back off to every 6s so long "Ask to join" waits still activate
    if (attempts > 45 && attempts % 3 !== 0) return;
    detectMeetingState();
  }, 2000);
}

function stopStatePolling() {
  if (stateDetectInterval) {
    clearInterval(stateDetectInterval);
    stateDetectInterval = null;
  }
}

window.__mm_onConsentRehydrated = () => {
  if (isOnMeetRoomUrl() && !isInCallSession) {
    detectMeetingState();
  }
};

document.addEventListener("click", (e) => {
  const target = e.target;
  // Never let clicks inside our own panel/toggle button or consent overlay trigger Meet handlers
  if (target?.closest?.('#mm-panel-root, #meetmaxxing-consent-overlay')) return;
  const btn = target?.closest?.('button, [role="button"]');
  if (btn) {
    const txt = (btn.innerText || btn.textContent || "").trim().toLowerCase();
    if (txt === "join now" || txt === "ask to join" || txt === "switch here" || txt === "rejoin") {
      console.log("[MeetMaxxing] User clicked Join/Rejoin. Polling for in-call state...");
      userStoppedSession = false;
      stopStatePolling();
      setTimeout(() => { detectMeetingState(); startStatePolling(); }, 1000);
      setTimeout(() => { if (!isInCallSession) detectMeetingState(); }, 2500);
    }
  }
  if (target?.closest?.('[aria-label*="Leave call" i], [data-tooltip*="Leave call" i], [aria-label*="End call" i], button[aria-label*="Leave" i], button[data-tooltip*="Leave" i], .VfPpkd-Bz112c-LgbsSe.yHy1rc.eT1oJ.ftVzxd, i[aria-label*="Leave call" i]') ||
      (btn && (btn.querySelector('i, span.google-material-icons, span.material-symbols-outlined')?.textContent || "").trim().toLowerCase() === "call_end")) {
    console.log("[MeetMaxxing] User clicked Leave call.");
    if (meetingId || isInCallSession) {
      const checkLeft = () => {
        if ((meetingId || isInCallSession) && isActuallyLeftMeeting()) endMeeting(true);
      };
      setTimeout(checkLeft, 450);
      setTimeout(checkLeft, 1200);
      setTimeout(checkLeft, 2200);
    }
  }
}, { capture: true });

const extRuntime = typeof chrome !== "undefined" && chrome.runtime?.id ? chrome.runtime : (typeof browser !== "undefined" && browser.runtime?.id ? browser.runtime : null);
if (extRuntime?.onMessage) {
  extRuntime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === "REQUEST_END_MEETING") {
      userStoppedSession = true;
      stopStatePolling();
      endMeeting(false);
      if (sendResponse) sendResponse({ ok: true });
    } else if (msg.type === "FLUSH_CAPTIONS") {
      if (typeof flushAllUtterances === "function") flushAllUtterances();
      if (sendResponse) sendResponse({ ok: true });
    } else if (msg.type === "ENABLE_CAPTIONS") {
      if (isInCallSession && isConsentGiven()) autoEnableCC();
      if (sendResponse) sendResponse({ ok: isInCallSession && isConsentGiven() });
    } else if (msg.type === "UPDATE_MEETING_ID" && msg.meetingId) {
      window.meetingId = meetingId = msg.meetingId;
    } else if (msg.type === "GET_MEET_STATE") {
      const inCall = isActuallyInCall();
      if (inCall && (!isInCallSession || !meetingId) && !userStoppedSession) {
        startMeeting();
      } else if (!inCall && (isInCallSession || meetingId) && isPostCallScreen()) {
        endMeeting(true);
      } else if (!inCall && isOnMeetRoomUrl()) {
        detectMeetingState();
      }
      if (sendResponse) {
        sendResponse({
          inCall,
          isInCallSession,
          meetingId,
          meetCode: getMeetCodeFromLocation(),
          consentGiven: isConsentGiven(),
          title: document.title,
        });
      }
      return true;
    } else if (msg.type === "GRANT_CONSENT" || msg.type === "CONSENT_GRANTED") {
      if (typeof applyConsentGranted === "function") {
        applyConsentGranted();
      } else {
        consentGiven = true;
        window.consentGiven = true;
        try { localStorage.setItem("mm_consent_granted", "true"); } catch (e) {}
        const overlay = document.getElementById("meetmaxxing-consent-overlay");
        if (overlay) overlay.remove();
        if (isActuallyInCall() && !isInCallSession) startMeeting();
      }
    }
  });
}

detectMeetingState();

let lastUrl = location.href;
let lastPathname = location.pathname;
let isHandlingUrlChange = false;
function handleUrlChange() {
  if (isHandlingUrlChange || location.href === lastUrl) return;
  isHandlingUrlChange = true;
  try {
    const pathnameChanged = location.pathname !== lastPathname;
    lastUrl = location.href;
    lastPathname = location.pathname;
    stopStatePolling();
    if (pathnameChanged) {
      userStoppedSession = false;
      if (isInCallSession || meetingId) endMeeting(true);
      if (typeof tryInjectPanel === "function") tryInjectPanel();
    }
    detectMeetingState();
  } finally {
    isHandlingUrlChange = false;
  }
}
window.addEventListener("popstate", handleUrlChange);
window.addEventListener("hashchange", handleUrlChange);
setInterval(handleUrlChange, 1000);

Object.assign(window, {
  isActuallyInCall, isPreJoinLobby, isActuallyLeftMeeting,
  detectMeetingState, startMeeting, endMeeting
});
})();
