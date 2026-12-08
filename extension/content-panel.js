/**
 * MeetMaxxing Content Script — Injected Side Panel Module
 * Injects a collapsible side panel into Google Meet DOM for Firefox and Chrome.
 *
 * Layout strategy:
 *   We append the panel to <html> (not <body>) so it escapes any Meet overflow containers.
 *   We shift Google Meet's root app container left instead of squishing <body> width,
 *   because Meet uses position:fixed for all chrome and body.width has no visual effect.
 */
(function () {
"use strict";

if (window.__mm_panel_loaded) return;
window.__mm_panel_loaded = true;

const runtimeAPI = typeof browser !== 'undefined' ? browser : chrome;

const MM_PANEL_WIDTH = 380; // px — keep in sync with CSS
let shiftedRoot = null;
let originalStyles = null;

// Detect and return Google Meet's root app element to shift
function getMeetRoot() {
  const candidates = [
    document.querySelector('body > div#yDmH0d'),
    document.querySelector('div[jscontroller][id="app"]'),
    document.querySelector('c-wiz[data-view-id]'),
    document.querySelector('div[data-call-ended]'),
    document.querySelector('body > div:first-child'),
  ];
  for (const el of candidates) {
    if (el && el !== document.body && el.getBoundingClientRect().height > 200) {
      return el;
    }
  }
  return document.body;
}

function applyMeetShift(collapsed) {
  if (!window.location.hostname.includes("meet.google.com")) return;
  const root = getMeetRoot();
  if (!root || root === document.body) return;
  if (shiftedRoot && shiftedRoot !== root && originalStyles) {
    Object.assign(shiftedRoot.style, originalStyles);
    shiftedRoot = null;
    originalStyles = null;
  }
  const wideEnough = typeof window.innerWidth !== "number" || window.innerWidth === 0 || window.innerWidth >= 680;
  if (collapsed || !wideEnough) {
    if (shiftedRoot === root && originalStyles) Object.assign(root.style, originalStyles);
    shiftedRoot = null;
    originalStyles = null;
  } else {
    if (shiftedRoot !== root) {
      shiftedRoot = root;
      originalStyles = { transition: root.style.transition, width: root.style.width, marginRight: root.style.marginRight, transform: root.style.transform };
    }
    const panel = document.getElementById('mm-panel-root');
    const width = panel?.getBoundingClientRect().width || MM_PANEL_WIDTH;
    root.style.transition = 'width 0.4s cubic-bezier(0.2,0,0,1), margin-right 0.4s cubic-bezier(0.2,0,0,1)';
    root.style.width = `calc(100vw - ${width}px)`;
    root.style.marginRight = `${width}px`;
    if (!originalStyles.transform || originalStyles.transform === 'none') root.style.transform = 'translateZ(0)';
  }
}

function injectMeetMaxxingPanel() {
  if (document.getElementById('mm-panel-root')) return;
  if (!runtimeAPI?.runtime?.id) return;

  let panelSrc;
  try {
    panelSrc = runtimeAPI.runtime.getURL('dist/index.html');
  } catch (e) {
    return;
  }

  const panel = document.createElement('div');
  panel.id = 'mm-panel-root';
  panel.className = 'mm-panel';

  const toggleTab = document.createElement('button');
  toggleTab.type = 'button';
  toggleTab.className = 'mm-toggle-tab';
  toggleTab.id = 'mm-toggle-btn';
  toggleTab.setAttribute('aria-label', 'Toggle MeetMaxxing Panel');
  toggleTab.title = 'Collapse MeetMaxxing Panel';
  toggleTab.innerHTML = `
    <svg class="mm-toggle-icon" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path id="mm-toggle-path" d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z"/>
    </svg>
  `;

  const iframe = document.createElement('iframe');
  iframe.id = 'mm-sidebar-iframe';
  iframe.className = 'mm-panel-content';
  iframe.src = panelSrc;
  iframe.setAttribute('allow', 'clipboard-write');
  iframe.setAttribute('frameborder', '0');

  panel.appendChild(toggleTab);
  panel.appendChild(iframe);
  // Append to <html> so it's always on top, outside Meet's root
  document.documentElement.appendChild(panel);

  let isCollapsed = false;
  try {
    isCollapsed = localStorage.getItem('mm_panel_collapsed') === 'true';
  } catch (e) {}

  function applyState(skipAnimation) {
    const pathEl = toggleTab.querySelector('#mm-toggle-path');
    toggleTab.setAttribute('aria-expanded', String(!isCollapsed));
    toggleTab.title = isCollapsed ? 'Expand MeetMaxxing Panel' : 'Collapse MeetMaxxing Panel';
    if (isCollapsed) {
      panel.classList.add('mm-collapsed');
      if (pathEl) pathEl.setAttribute('d', 'M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z');
      applyMeetShift(true);
    } else {
      panel.classList.remove('mm-collapsed');
      if (pathEl) pathEl.setAttribute('d', 'M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z');
      applyMeetShift(false);
      if (runtimeAPI?.runtime?.sendMessage) {
        try { runtimeAPI.runtime.sendMessage({ type: 'WAKE_SERVER' }); } catch (e) {}
      }
    }
    if (typeof window.__mm_syncVisibilityBtnPos === 'function') {
      try { window.__mm_syncVisibilityBtnPos(isCollapsed); } catch (e) {}
    }
    try {
      localStorage.setItem('mm_panel_collapsed', String(isCollapsed));
    } catch (e) {}
  }

  toggleTab.addEventListener('click', (e) => {
    e.stopPropagation();
    isCollapsed = !isCollapsed;
    applyState();
  });

  // Export toggle function BEFORE calling applyState
  window.__mm_togglePanel = (explicitCollapsed) => {
    isCollapsed = explicitCollapsed !== undefined ? Boolean(explicitCollapsed) : !isCollapsed;
    applyState();
  };

  window.__mm_isCollapsed = () => isCollapsed;

  window.addEventListener('resize', () => {
    if (panel.isConnected && panel.style.display !== 'none') {
      applyMeetShift(isCollapsed);
      window.__mm_syncVisibilityBtnPos?.(isCollapsed);
    }
  });

  applyState();
}

function isMeetRoomPathname(p) {
  const path = String(p || '/').trim();
  if (/^\/(landing|home|new|about|whoops|calling|getstarted|signin|login|auth|_\w*)(\/|$)/i.test(path)) {
    return false;
  }
  if (/^\/lookup\/[a-z0-9._-]+/i.test(path)) return true;
  return /^\/(?:u\/\d+\/)?[a-z]{2,5}-[a-z]{3,5}-[a-z]{2,5}(?:\/|$)/i.test(path);
}

function isMeetLoginBlockerVisible() {
  try {
    if (document.querySelector('button[aria-label*="leave" i], button[jsname="CQyAgc"]')) return false;
    for (const el of document.querySelectorAll('button, a, div[role="button"], h1, h2, [role="heading"]')) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || el.getClientRects().length === 0) continue;
      const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (txt === 'join now' || txt === 'ask to join' || txt === 'switch here') return false;
      if (txt === 'sign in' || txt.includes('use your google account') || txt.includes('sign in to')) {
        return true;
      }
    }
  } catch (e) {}
  return false;
}

function tryInjectPanel() {
  if (!window.location.hostname.includes("meet.google.com")) return;

  const p = window.location.pathname;
  const onMeetCall = isMeetRoomPathname(p) && !isMeetLoginBlockerVisible();

  const panel = document.getElementById('mm-panel-root');

  if (onMeetCall) {
    if (!panel) {
      injectMeetMaxxingPanel();
    } else {
      // Panel exists but might be hidden — restore it
      panel.style.removeProperty('display');
      const collapsed = panel.classList.contains('mm-collapsed');
      applyMeetShift(collapsed);
      if (typeof window.__mm_syncVisibilityBtnPos === 'function') {
        try { window.__mm_syncVisibilityBtnPos(collapsed); } catch (e) {}
      }
    }
  } else if (panel && panel.dataset.userOpened !== 'true') {
    // Not in a call room or on a login/landing page — hide panel & restore full width
    panel.style.setProperty('display', 'none', 'important');
    applyMeetShift(true);
    if (typeof window.__mm_syncVisibilityBtnPos === 'function') {
      try { window.__mm_syncVisibilityBtnPos(true); } catch (e) {}
    }
  } else {
    applyMeetShift(true);
  }
}

// Message listener — handles toolbar icon clicks & auto-visibility routed from background.js
runtimeAPI?.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'TOGGLE_PANEL' || msg?.type === 'TOGGLE_PANEL_OPEN' || msg?.type === 'ENSURE_PANEL_VISIBLE') {
    let panel = document.getElementById('mm-panel-root');
    if (!panel) {
      injectMeetMaxxingPanel();
      panel = document.getElementById('mm-panel-root');
    }
    if (panel) {
      panel.style.removeProperty('display');
      if (msg.type !== 'ENSURE_PANEL_VISIBLE') {
        panel.dataset.userOpened = 'true';
      }
    }

    if (msg.type !== 'ENSURE_PANEL_VISIBLE' && typeof window.__mm_togglePanel === 'function') {
      window.__mm_togglePanel(msg.type === 'TOGGLE_PANEL_OPEN' ? false : undefined);
    }

    const collapsed = panel?.classList.contains('mm-collapsed') ?? false;
    if (sendResponse) sendResponse({ success: true, collapsed });
    return true;
  }
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => setTimeout(tryInjectPanel, 1500));
} else {
  setTimeout(tryInjectPanel, 1500);
}

Object.assign(window, { injectMeetMaxxingPanel, tryInjectPanel });
})();
