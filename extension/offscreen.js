/**
 * MeetMaxxing Offscreen Script — Tab Audio Capture
 *
 * Chrome MV3 requires an offscreen document to run MediaRecorder on
 * a tab audio stream. This script:
 *  1. Receives the tab stream ID from background.js
 *  2. Opens the stream via getUserMedia (chromeMediaSource: 'tab')
 *  3. Records 5-second chunks with MediaRecorder
 *  4. Sends base64-encoded audio back to background.js
 *     which forwards it to the backend for Gemini transcription
 */

"use strict";

let recorder = null;
let audioStream = null;

function toFriendlyCaptureError(err) {
  const raw = String(err?.name || "") + " " + String(err?.message || err || "");
  if (/denied|dismissed|permission|notallowed/i.test(raw)) {
    return "Tab audio permission was blocked or dismissed. Allow audio access and try again.";
  }
  if (/notfound|unavailable|ended|inactive/i.test(raw)) {
    return "No active meeting tab audio found. Rejoin the call tab and try again.";
  }
  return "Could not start tab audio capture. Try reopening the Google Meet tab.";
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target !== "offscreen") return false;

  if (msg.type === "START_CAPTURE") {
    const { streamId, meetingId } = msg;
    startCapture(streamId, meetingId)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: toFriendlyCaptureError(err) }));
    return true;
  }

  if (msg.type === "STOP_CAPTURE") {
    stopCapture();
    sendResponse({ ok: true });
    return false;
  }
  return false;
});

async function startCapture(streamId, meetingId) {
  if (recorder && recorder.state !== "inactive") return { ok: true };

  try {
    // Open tab audio stream using Chrome tab capture stream ID
    audioStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });

    // Choose best available codec
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : "audio/webm";

    recorder = new MediaRecorder(audioStream, { mimeType });
    recorder.onerror = () => {
      stopCapture();
      try {
        chrome.runtime.sendMessage({
          type: "MIC_ERROR",
          message: "Tab audio recording stopped unexpectedly. Try restarting audio capture.",
        }, () => { void chrome.runtime?.lastError; });
      } catch {}
    };

    recorder.ondataavailable = async (event) => {
      if (!event.data || event.data.size < 100) return;

      // Convert Blob → base64
      const reader = new FileReader();
      reader.onloadend = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : "";
        if (!base64) return;

        // Send to background.js
        chrome.runtime.sendMessage({
          type: "AUDIO_CHUNK",
          meetingId,
          base64,
          mimeType,
        }, () => { let _ = chrome.runtime.lastError; });
      };
      reader.readAsDataURL(event.data);
    };

    // Emit a chunk every 5 seconds
    recorder.start(5000);
    console.log("[MeetMaxxing Offscreen] Recording started — capturing all participants.");
    return { ok: true };
  } catch (err) {
    stopCapture();
    const friendly = toFriendlyCaptureError(err);
    console.error("[MeetMaxxing Offscreen] Failed to start capture:", err?.message || err);
    chrome.runtime.sendMessage({ type: "MIC_ERROR", message: friendly }).catch(() => {});
    return { ok: false, error: friendly };
  }
}

function stopCapture() {
  if (recorder && recorder.state !== "inactive") {
    recorder.stop();
    recorder = null;
  }
  if (audioStream) {
    audioStream.getTracks().forEach((t) => t.stop());
    audioStream = null;
  }
  console.log("[MeetMaxxing Offscreen] Capture stopped.");
}
