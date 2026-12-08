/**
 * MeetMaxxing Content Script — UI Module
 * Handles Consent Banner, Captions Visibility Toggle, and Auto-CC enablement.
 */

(function () {
"use strict";

if (window.__mm_ui_loaded) return;
window.__mm_ui_loaded = true;

const runtimeUI = typeof chrome !== "undefined" && chrome.runtime?.id ? chrome : (typeof browser !== "undefined" && browser.runtime?.id ? browser : null);

var consentGiven = false;
var consentPath = "";
var consentDeclined = false;
try { consentPath = sessionStorage.getItem("mm_consent_call") || ""; consentGiven = consentPath === location.pathname; } catch (e) {}
var hideCaptionsStyle = null;
var visibilityAttachInterval = null;
var autoCcInterval = null;

function applyConsentGranted() {
  consentGiven = true;
  consentPath = location.pathname;
  consentDeclined = false;
  window.consentGiven = true;
  try { sessionStorage.setItem("mm_consent_call", location.pathname); } catch (e) {}
  const overlay = document.getElementById("meetmaxxing-consent-overlay");
  if (overlay) overlay.remove();
  if (typeof window.__mm_onConsentRehydrated === "function") {
    window.__mm_onConsentRehydrated();
  }
}

function isConsentGiven() {
  return consentGiven && consentPath === location.pathname;
}

function resetConsent() {
  consentGiven = false;
  consentPath = "";
  consentDeclined = false;
  window.consentGiven = false;
  document.getElementById("meetmaxxing-consent-overlay")?.remove();
  try { sessionStorage.removeItem("mm_consent_call"); } catch (e) {}
}

function showConsentUI(onAccept) {
  if (isConsentGiven() || consentDeclined || document.getElementById("meetmaxxing-consent-overlay")) return;

  const overlay = document.createElement("div");
  overlay.id = "meetmaxxing-consent-overlay";
  overlay.style.cssText = `
    position: fixed !important; bottom: 24px !important; left: 24px !important; z-index: 2147483647 !important;
    font-family: 'Inter', 'Google Sans', system-ui, sans-serif !important;
    animation: mm-slide-up 0.3s cubic-bezier(0, 0, 0.2, 1) !important;
  `;

  const modal = document.createElement("div");
  modal.style.cssText = `
    background: #1e1f20 !important; border: 1px solid rgba(227, 227, 227, 0.16) !important;
    border-radius: 24px !important; padding: 22px !important; width: 330px !important;
    box-shadow: 0 16px 36px rgba(0,0,0,0.5) !important; text-align: left !important;
    color: #e3e3e3 !important;
  `;

  modal.innerHTML = `
    <style>
      @keyframes mm-slide-up { from { opacity: 0; transform: translateY(20px) scale(0.95); } to { opacity: 1; transform: translateY(0) scale(1); } }
      .mm-btn { padding: 9px 18px; border-radius: 99px; font-weight: 700; font-size: 13px; cursor: pointer; border: none; transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1); }
      .mm-btn-primary { background: #a8c7fa; color: #0842a0; }
      .mm-btn-primary:hover { background: #d3e3fd; transform: translateY(-1px); }
      .mm-btn-primary:active { transform: scale(0.97); }
      .mm-btn-secondary { background: transparent; color: #a8c7fa; border: 1px solid rgba(168, 199, 250, 0.3); }
      .mm-btn-secondary:hover { background: rgba(168, 199, 250, 0.08); }
    </style>
    <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 10px;">
      <div style="width: 36px; height: 36px; background: #0842a0; border-radius: 12px; display: flex; align-items: center; justify-content: center; flex-shrink: 0;">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="#a8c7fa"><path d="M11 2L11.5 5.51869C11.8906 8.26786 14.1039 10.3708 16.8687 10.6382L20.5 10.9893L16.8687 11.3404C14.1039 11.6078 11.8906 13.7107 11.5 16.4599L11 19.9786L10.5 16.4599C10.1094 13.7107 7.8961 11.6078 5.13134 11.3404L1.5 10.9893L5.13134 10.6382C7.8961 10.3708 10.1094 8.26786 10.5 5.51869L11 2Z"></path></svg>
      </div>
      <div>
        <h3 style="margin: 0; font-size: 15px; font-weight: 800; color: #fff;">MeetMaxxing AI</h3>
        <span style="font-size: 11px; color: #a8c7fa;">AI Meeting Copilot</span>
      </div>
    </div>
    <p style="margin: 0 0 16px; font-size: 12px; line-height: 1.5; color: #c4c7c5;">
      Transcribes live captions during this call to provide real-time suggestions and executive recaps.
    </p>
    <div style="display: flex; gap: 10px; justify-content: flex-end;">
      <button id="mm-decline-btn" class="mm-btn mm-btn-secondary">Decline</button>
      <button id="mm-accept-btn" class="mm-btn mm-btn-primary">Allow & Start</button>
    </div>
  `;

  overlay.appendChild(modal);
  // Append to documentElement so Google Meet body styling cannot hide it
  document.documentElement.appendChild(overlay);

  document.getElementById("mm-accept-btn")?.addEventListener("click", () => {
    overlay.remove();
    applyConsentGranted();
    if (runtimeUI?.storage?.local) {
      try {
        runtimeUI.storage.local.set({ mm_consent_granted: true }, () => {
          void runtimeUI.runtime?.lastError;
        });
      } catch (e) {}
    }
    if (typeof safeSendMessage === "function") {
      safeSendMessage({ type: "GRANT_CONSENT" });
      safeSendMessage({ type: "ENSURE_SIDE_PANEL_OPEN" });
    }
    if (onAccept) onAccept();
  });

  document.getElementById("mm-decline-btn")?.addEventListener("click", () => {
    consentDeclined = true;
    overlay.remove();
    console.log("[MeetMaxxing] Consent declined. Extension inactive.");
  });
}

function toggleHideCaptions() {
  if (!hideCaptionsStyle) {
    hideCaptionsStyle = document.createElement("style");
    hideCaptionsStyle.id = "mm-hide-captions-style";
    hideCaptionsStyle.textContent = `
      :is(div[class*="a4cQT"], div[class*="iTtpOb"], div[jsname="dsSS6e"], div[class*="bhZ0Nb"],
      .iOzk7, [jscontroller="KPn5nb"], [jsname="dsyhDe"],
      [role="region"][aria-label*="caption" i], [role="region"][aria-label*="subtitle" i]):not(:has(button, [role="button"], [role="menuitem"])) {
        opacity: 0 !important;
        pointer-events: none !important;
        height: 0 !important;
        overflow: hidden !important;
      }
    `;
    document.head.appendChild(hideCaptionsStyle);
  } else {
    hideCaptionsStyle.remove();
    hideCaptionsStyle = null;
  }
}

function findCaptionToggleButtons(includeHidden = false) {
  const matches = new Set(
    document.querySelectorAll(
      'button[aria-label*="caption" i], button[aria-label*="subtitle" i], ' +
      'button[data-tooltip*="caption" i], button[data-tooltip-id*="caption" i], ' +
      'button[jsname="r8qRAd"], button[jsname="bH73pd"], ' +
      '[role="menuitem"][aria-label*="caption" i], [role="menuitemcheckbox"][aria-label*="caption" i], ' +
      '[role="switch"][aria-label*="caption" i]'
    )
  );
  for (const btn of document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="switch"]')) {
    const icon = btn.querySelector('i, span.google-material-icons, span.material-symbols-outlined');
    const iconTxt = (icon?.textContent || "").trim().toLowerCase();
    const labelTxt = (btn.getAttribute("aria-label") || btn.getAttribute("data-tooltip") || btn.textContent || "").trim().toLowerCase();
    if (
      iconTxt === "closed_caption" ||
      iconTxt === "closed_caption_off" ||
      iconTxt === "subtitles" ||
      iconTxt === "subtitles_off" ||
      /^(turn (on|off)|show|hide) captions$/i.test(labelTxt)
    ) {
      matches.add(btn);
    }
  }
  return [...matches].filter(btn => {
    try {
      if (btn.closest('[aria-hidden="true"], #mm-panel-root, #meetmaxxing-consent-overlay') || btn.disabled) return false;
      const visible = btn.getClientRects().length > 0 && getComputedStyle(btn).display !== "none";
      const label = (btn.getAttribute("aria-label") || btn.getAttribute("data-tooltip") || btn.textContent || "").trim();
      return visible || (includeHidden && /^turn on captions(?:\s*\(.*\))?$/i.test(label));
    } catch (e) {
      return true;
    }
  });
}

function injectVisibilityButton() {
  if (document.getElementById("mm-caption-visibility-btn")) return;
  const btn = document.createElement("button");
  btn.id = "mm-caption-visibility-btn";
  btn.type = "button";

  const getRightOffset = () => {
    const panel = document.getElementById("mm-panel-root");
    const panelOpen = panel && panel.style.display !== "none" && !panel.classList.contains("mm-collapsed");
    return panelOpen ? `${Math.min((panel.getBoundingClientRect().width || 380) + 16, window.innerWidth - 48)}px` : "18px";
  };

  btn.style.cssText = `
    position: fixed !important; bottom: 86px !important; right: ${getRightOffset()} !important;
    z-index: 2147483645 !important;
    background: #1e1f20; color: #e3e3e3; height: 34px; padding: 0 12px;
    border-radius: 9999px; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    cursor: pointer; border: 1px solid rgba(255,255,255,0.16);
    font-family: 'Inter', 'Google Sans', system-ui, sans-serif; font-size: 11.5px; font-weight: 700;
    box-shadow: 0 4px 14px rgba(0,0,0,0.4); transition: right 0.35s cubic-bezier(0.2,0,0,1), background 0.2s;
  `;

  window.__mm_syncVisibilityBtnPos = (collapsed) => {
    const el = document.getElementById("mm-caption-visibility-btn");
    if (!el) return;
    el.style.setProperty("right", collapsed ? "18px" : getRightOffset(), "important");
  };

  const eyeOpenSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3c5.392 0 9.878 3.88 10.819 9-.94 5.12-5.427 9-10.819 9-5.392 0-9.878-3.88-10.819-9C2.121 6.88 6.608 3 12 3zm0 16a9.005 9.005 0 0 0 8.777-7A9.005 9.005 0 0 0 12 5a9.005 9.005 0 0 0-8.777 7A9.005 9.005 0 0 0 12 19zm0-2a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-2a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"></path></svg>`;
  const eyeCloseSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M10.94 6.088c.348-.057.708-.088 1.06-.088 5.392 0 9.878 3.88 10.819 9-.263 1.43-.876 2.733-1.723 3.84l-1.446-1.445a9.006 9.006 0 0 0 1.15-2.395A9.005 9.005 0 0 0 12 5c-.476 0-.94.037-1.393.107l.333 1.011zm9.645 15.427-1.414 1.414-3.791-3.79a11.196 11.196 0 0 1-3.38.261c-5.392 0-9.878-3.88-10.819-9a10.966 10.966 0 0 1 2.37-4.47l-2.228-2.228 1.414-1.414 17.848 17.848zM4.654 7.483A9.013 9.013 0 0 0 3.223 12a9.005 9.005 0 0 0 8.777 7c.803 0 1.58-.105 2.316-.304L12.52 16.9a5 5 0 0 1-5.421-5.42L4.654 7.483zM14 12a2 2 0 0 1-2 2l-1.748-1.748c.046-.732.616-1.302 1.348-1.348L14 12.001zM11.95 7a5 5 0 0 1 4.95 4.95l-1.921-1.921A3.003 3.003 0 0 0 11.95 7z"></path></svg>`;

  if (!hideCaptionsStyle) toggleHideCaptions();
  const parser = new DOMParser();
  const openIcon = parser.parseFromString(eyeOpenSvg, "image/svg+xml").documentElement;
  const closeIcon = parser.parseFromString(eyeCloseSvg, "image/svg+xml").documentElement;

  const setVisual = (hidden) => {
    const label = document.createElement("span");
    label.textContent = hidden ? "CC Hidden" : "CC Visible";
    btn.replaceChildren((hidden ? closeIcon : openIcon).cloneNode(true), label);
    btn.style.background = hidden ? "#601410" : "#1e1f20";
    btn.style.color = hidden ? "#f9dedc" : "#e3e3e3";
    btn.style.borderColor = hidden ? "rgba(242,184,181,0.45)" : "rgba(255,255,255,0.16)";
    btn.title = hidden ? "Click to show Meet live captions on screen" : "Click to hide Meet live captions on screen";
  };

  setVisual(true);

  btn.onclick = () => {
    toggleHideCaptions();
    setVisual(Boolean(hideCaptionsStyle));
  };

  // Mount safely on documentElement so Meet's updated bottom control bar layout never gets displaced
  document.documentElement.appendChild(btn);
}

function setCcUnavailableFlag(unavailable) {
  try {
    if (chrome?.runtime?.id && chrome?.storage?.local) {
      chrome.storage.local.set({ ccUnavailable: Boolean(unavailable) });
    }
  } catch (e) {}
}

function autoEnableCC() {
  if (autoCcInterval) { clearInterval(autoCcInterval); autoCcInterval = null; }
  let attempts = 0;
  let clickedAt = 0;
  let openedMenu = null;
  autoCcInterval = setInterval(() => {
    attempts++;
    let ccBtns = findCaptionToggleButtons();
    if (!ccBtns.length && attempts >= 3) ccBtns = findCaptionToggleButtons(true);
    for (const btn of ccBtns) {
      const ariaPressed = btn.getAttribute("aria-pressed");
      const isPressed = ariaPressed === "true" || btn.classList.contains("VfPpkd-Bz112c-LgbsSe-OWXEXe-INsBxf");
      const label = (btn.getAttribute("aria-label") || btn.getAttribute("data-tooltip") || btn.textContent || "").toLowerCase();
      const icon = btn.querySelector('i, span.google-material-icons, span.material-symbols-outlined');
      const iconText = (icon?.textContent || "").trim().toLowerCase();

      const alreadyOn = isPressed || /turn off|disable|hide captions/i.test(label);
      if (alreadyOn) {
        console.log("[MeetMaxxing] CC already enabled.");
        setCcUnavailableFlag(false);
        if (openedMenu && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
        clearInterval(autoCcInterval);
        autoCcInterval = null;
        return;
      }

      if (!clickedAt && (ariaPressed === "false" || iconText === "closed_caption_off" || iconText === "subtitles_off" || /turn on|show captions|enable captions/i.test(label))) {
        btn.click();
        clickedAt = attempts;
        break;
      }
    }
    const activeRegion = document.querySelector('[role="region"][aria-label*="caption" i], [role="region"][aria-label*="subtitle" i], div[class*="a4cQT"]');
    if (!ccBtns.length && activeRegion && activeRegion.textContent?.trim()) {
      setCcUnavailableFlag(false);
      if (openedMenu && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
      clearInterval(autoCcInterval);
      autoCcInterval = null;
      return;
    }
    if (!ccBtns.length && !openedMenu && attempts >= 2) {
      const menu = document.querySelector('button[aria-label*="more options" i], [role="button"][aria-label*="more options" i], button[aria-label*="more controls" i]');
      if (menu && menu.getClientRects().length && menu.getAttribute("aria-expanded") !== "true") {
        openedMenu = menu;
        menu.click();
      }
    }
    if (clickedAt && attempts - clickedAt >= 3) {
      setCcUnavailableFlag(true);
      if (openedMenu && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
      clearInterval(autoCcInterval);
      autoCcInterval = null;
      return;
    }
    if (attempts === 8) {
      setCcUnavailableFlag(true);
    }
    if (attempts >= 20) {
      if (openedMenu && openedMenu.getAttribute("aria-expanded") === "true") openedMenu.click();
      clearInterval(autoCcInterval);
      autoCcInterval = null;
      console.log("[MeetMaxxing] Gave up trying to auto-enable CC after 20 seconds.");
    }
  }, 1000);
}

function cleanupUI() {
  if (visibilityAttachInterval) { clearInterval(visibilityAttachInterval); visibilityAttachInterval = null; }
  if (autoCcInterval) { clearInterval(autoCcInterval); autoCcInterval = null; }
  setCcUnavailableFlag(false);
  const toggleBtn = document.getElementById("mm-caption-visibility-btn");
  if (toggleBtn) toggleBtn.remove();
  if (hideCaptionsStyle) {
    hideCaptionsStyle.remove();
    hideCaptionsStyle = null;
  }
}

Object.assign(window, {
  isConsentGiven, applyConsentGranted, resetConsent, showConsentUI, toggleHideCaptions,
  injectVisibilityButton, autoEnableCC, cleanupUI, findCaptionToggleButtons
});
})();
