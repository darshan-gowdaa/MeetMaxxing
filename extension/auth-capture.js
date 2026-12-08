"use strict";

// Last token/signout we processed, so React StrictMode double-effects or
// duplicate retries stay idempotent while still replying to the page.
let lastCaptured = { token: "", at: 0 };
let lastSignOutAt = 0;
const CAPTURE_DEDUP_MS = 2000;

function getExtensionApi() {
  if (typeof chrome !== "undefined" && chrome.runtime?.id && chrome.storage?.local) return chrome;
  if (typeof browser !== "undefined" && browser.runtime?.id && browser.storage?.local) return browser;
  return null;
}

function notifyBackground(msg) {
  const api = getExtensionApi();
  if (!api?.runtime?.sendMessage) return;
  try {
    const p = api.runtime.sendMessage(msg, () => {
      void api.runtime?.lastError;
    });
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) {}
}

function writeStorage(data, cb) {
  const api = getExtensionApi();
  if (!api?.storage?.local) return;
  try {
    const maybePromise = api.storage.local.set(data, () => {
      void api.runtime?.lastError;
      if (cb) cb();
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise.then(() => { if (cb) cb(); }).catch(() => {});
    }
  } catch (e) {}
}

function removeStorage(keys, cb) {
  const api = getExtensionApi();
  if (!api?.storage?.local) return;
  try {
    const maybePromise = api.storage.local.remove(keys, () => {
      void api.runtime?.lastError;
      if (cb) cb();
    });
    if (maybePromise && typeof maybePromise.then === "function") {
      maybePromise.then(() => { if (cb) cb(); }).catch(() => {});
    }
  } catch (e) {}
}

function isTokenExpiredClient(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3 || !parts[1]) return false;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded));
    return typeof payload?.exp === "number" && Date.now() >= payload.exp * 1000;
  } catch (e) {
    return false;
  }
}

window.addEventListener("message", (event) => {
  // Only accept messages from this same page's origin. This rejects spoofed
  // tokens injected by cross-origin iframes or other windows.
  if (event.source !== window || event.origin !== window.location.origin) return;
  if (!event.data || typeof event.data !== "object") return;

  if (event.data.type === "MEETMAXXING_KEYS_UPDATED") {
    if (!getExtensionApi()) return;
    const updatedAt = typeof event.data.updatedAt === "number" ? event.data.updatedAt : Date.now();
    const payload = event.data.payload && typeof event.data.payload === "object" ? event.data.payload : null;
    const patch = { engineUpdatedAt: updatedAt };
    if (payload?.activeLabel) patch.poweredBy = String(payload.activeLabel);
    writeStorage(patch);
    notifyBackground({ type: "ENGINE_CONFIG_UPDATED", payload, updatedAt });
    return;
  }

  if (event.data.type === "MEETMAXXING_SIGN_OUT") {
    const now = Date.now();
    const replySignOut = () =>
      window.postMessage({ type: "MEETMAXXING_SIGN_OUT_SUCCESS" }, window.location.origin);

    if (now - lastSignOutAt < CAPTURE_DEDUP_MS) {
      replySignOut();
      return;
    }
    lastSignOutAt = now;
    lastCaptured = { token: "", at: 0 };

    removeStorage(["authToken", "authRefreshToken", "engineStatus"], () => {
      writeStorage({ authState: "anonymous" }, replySignOut);
    });
    notifyBackground({ type: "SIGN_OUT" });
    return;
  }

  if (event.data.type !== "MEETMAXXING_AUTH_TOKEN") return;
  if (typeof event.data.token !== "string" || !event.data.token) return;

  if (!getExtensionApi()) return;

  const token = event.data.token;
  const refreshToken = typeof event.data.refreshToken === "string" ? event.data.refreshToken : "";
  const issuedAt = typeof event.data.issuedAt === "number" ? event.data.issuedAt : Date.now();
  const expired = isTokenExpiredClient(token);
  const now = Date.now();
  const isDuplicate = token === lastCaptured.token && (now - lastCaptured.at) < CAPTURE_DEDUP_MS;

  const replySuccess = () =>
    window.postMessage({ type: "MEETMAXXING_AUTH_SUCCESS" }, window.location.origin);

  // Idempotent: if we just wrote this exact token, still nudge background in case it slept.
  if (isDuplicate) {
    notifyBackground({ type: "AUTH_TOKEN_UPDATED", token, refreshToken, issuedAt });
    replySuccess();
    return;
  }
  lastCaptured = { token, at: now };

  const data = { authToken: token, authState: expired ? "expired" : "authenticated" };
  if (refreshToken) {
    data.authRefreshToken = refreshToken;
  }

  writeStorage(data, () => {
    notifyBackground({ type: "AUTH_TOKEN_UPDATED", token, refreshToken, issuedAt });
    replySuccess();
  });
});

// Announce presence so the page can immediately handshake without race conditions
try {
  window.postMessage({ type: "MEETMAXXING_EXTENSION_READY" }, window.location.origin);
} catch (e) {}
