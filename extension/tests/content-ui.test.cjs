const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function loadUI(buttons = [], savedConsent = null) {
  const storage = { getItem: () => savedConsent, setItem() {}, removeItem() {} };
  const session = new Map();
  const sessionStorage = { getItem: (key) => session.get(key) || null, setItem: (key, value) => session.set(key, value), removeItem: (key) => session.delete(key) };
  let tick;
  const document = {
    querySelectorAll: (selector) => selector.includes('[role="button"]') ? buttons : [],
    querySelector: () => null,
    getElementById: () => null,
  };
  const context = { window: {}, document, location: { pathname: '/abc-defg-hij' }, localStorage: storage, sessionStorage, console, setInterval: (fn) => (tick = fn, 1), clearInterval() {}, getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../content-ui.js'), 'utf8'), context);
  return { ...context.window, tick: () => tick() };
}

function captionButton(label) {
  return {
    textContent: label,
    getAttribute: (name) => name === 'aria-label' ? label : null,
    getClientRects: () => [1],
    closest: () => null,
    querySelector: () => null,
    classList: { contains: () => false },
    clicks: 0,
    click() { this.clicks++; },
  };
}

test('caption finder recognizes accessible role-button captions controls', () => {
  const button = captionButton('Turn on captions');
  const ui = loadUI([button]);
  assert.equal(ui.findCaptionToggleButtons().length, 1);
  ui.autoEnableCC();
  ui.tick();
  assert.equal(button.clicks, 1);
});

test('caption enabling never turns off an already enabled captions control', () => {
  const button = captionButton('Turn off captions');
  const ui = loadUI([button]);
  ui.autoEnableCC();
  ui.tick();
  assert.equal(button.clicks, 0);
});

test('caption enabling can activate an explicitly labelled hidden control', () => {
  const button = captionButton('Turn on captions');
  button.getClientRects = () => [];
  const ui = loadUI([button]);
  ui.autoEnableCC();
  ui.tick();
  ui.tick();
  ui.tick();
  assert.equal(button.clicks, 1);
});

test('Chromium with a browser global is not identified as Firefox', () => {
  const api = { runtime: { getManifest: () => ({ manifest_version: 3 }) }, storage: {} };
  const context = { browser: api, chrome: api };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../compat.js'), 'utf8'), context);
  assert.equal(context.ext.isFx, false);
});

test('consent from an earlier call is not reused for a new tab', () => {
  assert.equal(loadUI([], 'true').isConsentGiven(), false);
});

test('consent is granted explicitly and cleared after the call', () => {
  const ui = loadUI();
  ui.applyConsentGranted();
  assert.equal(ui.isConsentGiven(), true);
  ui.resetConsent();
  assert.equal(ui.isConsentGiven(), false);
});

test('Firefox package is identified correctly', () => {
  const api = { runtime: { getManifest: () => ({ manifest_version: 2, browser_specific_settings: { gecko: {} } }) }, storage: {} };
  const context = { browser: api, chrome: api };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../compat.js'), 'utf8'), context);
  assert.equal(context.ext.isFx, true);
});

test('updater selects the current browser archive and never the other browser', () => {
  const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
  const implementation = source.match(/function pickReleaseAssetUrl\(releaseData\) \{[\s\S]*?\n\}/)[0];
  const release = { html_url: 'https://example.test/release', assets: [
    { name: 'meetmaxxing-firefox.zip', browser_download_url: 'firefox.zip' },
    { name: 'meetmaxxing-chrome.zip', browser_download_url: 'chrome.zip' },
  ] };
  for (const [isFx, expected] of [[true, 'firefox.zip'], [false, 'chrome.zip']]) {
    const context = { ext: { isFx }, GITHUB_RELEASES_WEB: 'fallback' };
    vm.runInNewContext(implementation, context);
    assert.equal(context.pickReleaseAssetUrl(release), expected);
    assert.equal(context.pickReleaseAssetUrl({ ...release, assets: release.assets.filter((asset) => asset.browser_download_url !== expected) }), release.html_url);
  }
});
