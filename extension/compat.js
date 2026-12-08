/**
 * compat.js — unified browser API shim for Chrome + Firefox MV2
 * Loaded before background.js in both manifests.
 * Provides `ext.*` as a promise-based API regardless of browser.
 */
"use strict";

var ext = globalThis.ext || (() => {
  const isFx = typeof browser !== "undefined" && Boolean(browser.runtime?.getManifest?.()?.browser_specific_settings?.gecko);
  const api = isFx ? browser : chrome;

  // Wrap chrome's callback-based storage in promises to match Firefox
  const storage = {
    get: (keys) =>
      isFx
        ? api.storage.local.get(keys)
        : new Promise((r) => api.storage.local.get(keys, r)),
    set: (data) =>
      isFx
        ? api.storage.local.set(data)
        : new Promise((r) => api.storage.local.set(data, r)),
    remove: (keys) =>
      isFx
        ? api.storage.local.remove(keys)
        : new Promise((r) => api.storage.local.remove(keys, r)),
  };

  // Wrap tabs.sendMessage — Firefox returns a promise, Chrome uses callback
  const sendTabMessage = (tabId, msg) =>
    isFx
      ? api.tabs.sendMessage(tabId, msg).catch(() => null)
      : new Promise((r) => {
          try {
            api.tabs.sendMessage(tabId, msg, (res) => {
              if (api.runtime.lastError) {
                r(null);
              } else {
                r(res !== undefined ? res : true);
              }
            });
          } catch (e) {
            r(null);
          }
        });

  // Wrap runtime.sendMessage — silences "no receiver" errors
  const broadcast = (msg) => {
    if (isFx) {
      api.runtime.sendMessage(msg).catch(() => {});
    } else {
      try {
        api.runtime.sendMessage(msg, () => {
          let _ = api.runtime.lastError;
        });
      } catch (e) {}
    }
  };

  // Token-refresh alarm/interval abstraction
  const setRefreshAlarm = (cb) => {
    const MS = 45 * 60 * 1000;
    if (!isFx && api.alarms) {
      api.alarms.create("refreshToken", { periodInMinutes: 45 });
      api.alarms.onAlarm.addListener((a) => {
        if (a.name === "refreshToken") cb();
      });
    } else {
      setInterval(cb, MS);
    }
  };

  // Browser action click listener — chrome.action (MV3) or chrome.browserAction (MV2)
  const onActionClicked = (cb) => {
    const actionApi = isFx
      ? api.browserAction
      : api.action || api.browserAction;
    if (actionApi?.onClicked) actionApi.onClicked.addListener(cb);
  };

  // Query tabs — uniform promise + callback support for Chrome and Firefox
  const queryTabs = (queryInfo, callback) => {
    if (isFx) {
      const p = api.tabs.query(queryInfo);
      if (typeof callback === "function") {
        p.then(callback).catch(() => callback([]));
      }
      return p;
    }
    return new Promise((resolve) => {
      try {
        api.tabs.query(queryInfo, (result) => {
          void api.runtime?.lastError;
          if (typeof callback === "function") callback(result || []);
          resolve(result || []);
        });
      } catch (e) {
        if (typeof callback === "function") callback([]);
        resolve([]);
      }
    });
  };

  // Create tab abstraction
  const createTab = (createProperties) => {
    if (isFx) {
      return api.tabs.create(createProperties);
    }
    return new Promise((resolve) => {
      try {
        api.tabs.create(createProperties, (tab) => {
          void api.runtime?.lastError;
          resolve(tab);
        });
      } catch (e) {
        resolve(null);
      }
    });
  };

  const updateTab = (tabId, updateProperties) => {
    if (isFx) {
      return api.tabs.update(tabId, updateProperties);
    }
    return new Promise((resolve) => {
      try {
        api.tabs.update(tabId, updateProperties, (tab) => {
          void api.runtime?.lastError;
          resolve(tab || null);
        });
      } catch (e) {
        resolve(null);
      }
    });
  };

  // Toolbar badge helper — chrome.action (MV3) or browserAction (MV2)
  const setBadge = (text, bgColor, textColor) => {
    try {
      const actionApi = isFx ? api.browserAction : (api.action || api.browserAction);
      if (!actionApi?.setBadgeText) return;
      const p1 = actionApi.setBadgeText({ text: String(text || "") });
      if (p1 && typeof p1.catch === "function") p1.catch(() => {});
      if (bgColor && actionApi.setBadgeBackgroundColor) {
        const p2 = actionApi.setBadgeBackgroundColor({ color: bgColor });
        if (p2 && typeof p2.catch === "function") p2.catch(() => {});
      }
      if (textColor && actionApi.setBadgeTextColor) {
        const p3 = actionApi.setBadgeTextColor({ color: textColor });
        if (p3 && typeof p3.catch === "function") p3.catch(() => {});
      }
    } catch (e) {}
  };

  return {
    isFx,
    api,
    storage,
    sendTabMessage,
    broadcast,
    setRefreshAlarm,
    onActionClicked,
    setBadge,
    commandsOnCommand: api.commands?.onCommand || null,
    runtime: api.runtime,
    tabs: Object.assign({}, api.tabs, { query: queryTabs, create: createTab, update: updateTab }),
    storageOnChanged: api.storage.onChanged,
  };
})();
globalThis.ext = ext;
