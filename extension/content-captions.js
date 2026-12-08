/**
 * MeetMaxxing Content Script — Caption Scraper & Utterance Tracker
 */
(function () {
"use strict";

if (window.__mm_captions_loaded) return;
window.__mm_captions_loaded = true;

const SILENCE_MS = 1400, INTERIM_THROTTLE_MS = 350, MAX_CHARS = 220, DEDUP_TTL = 4000, HISTORY_TTL = 45000;
let captionObserver = null, targetedContainerObserver = null, scanDebounce = null;
const utteranceMap = new Map(), recentSent = new Map(), lastSentText = new Map(), speakerHistory = new Map();
const rowIdMap = new WeakMap();
const rowStateMap = new WeakMap();
const flushedRowText = new WeakMap();
let nextRowId = 1;
let ccClearedAfterCaption = false;

const TEXT_SELECTORS = [
  '.ygicle', '.VbkSUe', '.bh44bd',
  '[jsname="tgaKEf"]', '[jsname="YSxPC"]', '[jsname="bltWBb"]', '[jsname="V67aGc"]',
  '.nMS8Ac', '.CNusmb span', '.CNusmb',
  '.TBMuR [jsname="tgaKEf"]', '.iOglke [jsname="tgaKEf"]'
];
const SPEAKER_SELECTORS = [
  '.NWpY1d', '.KcIKyf', '[jsname="r4nke"]', '[jsname="RDVNB"]',
  '.zs7s8d', '.KF4T6b', '[data-sender-name]', '[data-self-name]',
  '.TBMuR .zs7s8d', '.iOglke .zs7s8d'
];
const CONTAINER_SELECTORS = [
  '[role="region"][aria-label*="caption" i]',
  '[role="region"][aria-label*="subtitle" i]',
  '[aria-live="polite"][aria-label*="caption" i]',
  '[aria-live="assertive"][aria-label*="caption" i]',
  'div[class*="a4cQT"]', '.a4cQT', 'div[class*="iTtpOb"]', '.iOzk7',
  '[jsname="dsSS6e"]', 'div[class*="bhZ0Nb"]',
  '.vNKgIf.UDinHf', '[jscontroller="KPn5nb"]', '[jsname="dsyhDe"]', '[jsname="jTNmtb"]',
  '.iOglke', '.TBMuR'
];
const BLOCK_SELECTORS = '.nMcdL, .bj4p3b, .TBMuR, .iOglke';
const EXCLUDED_ANCESTOR = 'button, [role="menu"], [role="listbox"], [role="toolbar"], [role="tooltip"], .rHGeGc-aPP78e, .IMKgW, .GvZY2, .VfPpkd-PtP14e';

const TEXT_QUERY = TEXT_SELECTORS.join(', '), SPEAKER_QUERY = SPEAKER_SELECTORS.join(', '), CONTAINER_QUERY = CONTAINER_SELECTORS.join(', ');

const IGNORE_SUBSTRINGS = [
  "Speakers (", "Microphone (", "Microphone Array", "Smart Sound Technology", "Digital Microphones",
  "Intel Smart Sound", "Realtek", "Turn on captions", "Turn off captions", "You're muted",
  "joined the meeting", "left the meeting", "Pin to your screen", "More options", "Visual effects",
  "Send a message", "People (", "Host controls", "Raise hand", "Present now", "Leave call",
  "Check your audio", "Switch camera", "Apply visual effects", "Report a problem",
  "Troubleshooting", "Captions (CC)", "Share screen", "Open queue", "Meeting details",
  "Audio device", "Speaker Array", "Default - ", "Communications - ", "System Audio",
  "Jump to the bottom", "Caption settings"
];
const EXACT_ICON_OR_UI_REGEX = /^(mic_none|mic_off|videocam|videocam_off|volume_up|volume_off|closed_caption|closed_caption_off|arrow_downward|keyboard_arrow_down|format_size|circle|language|settings|info|check|close|menu|share|person|group|more_vert|expand_more|expand_less|activity|communication|you|participant|default|tiny|small|medium|large|huge|jumbo|white|black|blue|green|red|yellow|cyan|magenta)$/i;

function getRowId(el) {
  let id = rowIdMap.get(el);
  if (!id) {
    id = nextRowId++;
    rowIdMap.set(el, id);
  }
  return id;
}

function isIgnorePhrase(text) {
  if (!text) return true;
  const clean = text.trim();
  if (!clean) return true;
  if (EXACT_ICON_OR_UI_REGEX.test(clean)) return true;
  const lower = clean.toLowerCase();
  for (const phrase of IGNORE_SUBSTRINGS) {
    if (clean.includes(phrase) || lower === phrase.toLowerCase()) return true;
  }
  return clean.includes("(") && (clean.includes("Audio") || clean.includes("Microphone") || clean.includes("Speaker") || clean.includes("Intel") || clean.includes("USB") || clean.includes("Bluetooth"));
}

function cleanCaptionText(raw) {
  if (!raw) return "";
  let text = raw
    .replace(/arrow_downward\s*Jump to the bottom/gi, "")
    .replace(/Jump to the bottom/gi, "")
    .replace(/arrow_downward/gi, "")
    .replace(/keyboard_arrow_down/gi, "")
    .replace(/closed_caption(_off)?/gi, "")
    .replace(/format_size/gi, "")
    .trim();
  if (/^You([A-Z])/.test(text)) text = text.replace(/^You([A-Z])/, "$1");
  else if (/^You\s+/.test(text)) text = text.replace(/^You\s+/, "");
  return text.trim();
}

function isCleanCaption(text) {
  return !(!text || text.length < 2 || isIgnorePhrase(text));
}

function isNodeExcluded(el) {
  if (!el) return true;
  if (el.closest(EXCLUDED_ANCESTOR)) return true;
  if (el.closest('[aria-hidden="true"]')) return true;
  // Do NOT require height > 0 or opacity > 0 because MeetMaxxing's own hide-captions style sets height: 0; opacity: 0.
  try {
    if (getComputedStyle(el).display === 'none') return true;
  } catch (e) {}
  return false;
}

function isUsableSpeakerName(name, el, textEl) {
  if (!name || name.length >= 50 || isIgnorePhrase(name)) return false;
  if (el && (el === textEl || textEl?.contains(el) || el.contains(textEl))) return false;
  const t = textEl?.textContent?.trim();
  if (t && name === t) return false;
  return true;
}

function findSpeaker(textEl) {
  if (!textEl) return "Participant";
  let sib = textEl.previousElementSibling;
  for (let i = 0; i < 6 && sib; i++, sib = sib.previousElementSibling) {
    const s = sib.matches(SPEAKER_QUERY) ? sib : sib.querySelector(SPEAKER_QUERY);
    const name = s?.textContent?.trim();
    if (isUsableSpeakerName(name, s || sib, textEl)) return name;
  }
  let node = textEl.parentElement;
  for (let i = 0; i < 8 && node && node !== document.body; i++, node = node.parentElement) {
    if (node.dataset?.senderName && !isIgnorePhrase(node.dataset.senderName)) return node.dataset.senderName;
    if (node.dataset?.selfName && !isIgnorePhrase(node.dataset.selfName)) return node.dataset.selfName;
    const s = node.querySelector(SPEAKER_QUERY);
    const name = s?.textContent?.trim();
    if (isUsableSpeakerName(name, s, textEl)) return name;
    const aria = node.getAttribute("aria-label") || "";
    if (aria.startsWith("Caption from ")) return aria.replace("Caption from ", "").trim();
  }
  const container = textEl.closest(CONTAINER_QUERY);
  if (container) {
    const s = container.querySelector(SPEAKER_QUERY);
    const name = s?.textContent?.trim();
    if (isUsableSpeakerName(name, s, textEl)) return name;
  }
  return "You";
}

function extractSpeakerFromBlock(blockEl, textEl) {
  if (!blockEl) return { speaker: "You", speakerEl: null };
  const sEl = blockEl.querySelector(SPEAKER_QUERY);
  const explicit = sEl?.textContent?.trim();
  if (isUsableSpeakerName(explicit, sEl, textEl)) return { speaker: explicit, speakerEl: sEl };

  // Structural fallback: in modern Meet rows with an avatar img, first short span/div before text is speaker
  const avatar = blockEl.querySelector('img[src*="googleusercontent"], img[data-iml], img[alt]');
  if (avatar) {
    const candidates = blockEl.querySelectorAll('span, div');
    for (const cand of candidates) {
      if (cand === textEl || textEl?.contains(cand) || cand.contains(textEl)) continue;
      if (cand.closest('button, [aria-hidden="true"]') || cand.querySelector('img')) continue;
      if (cand.children.length > 1) continue;
      const txt = cand.textContent?.trim();
      if (txt && txt.length >= 2 && txt.length < 40 && !isIgnorePhrase(txt) && txt.split(/\s+/).length <= 5) {
        return { speaker: txt, speakerEl: cand };
      }
    }
  }
  return { speaker: findSpeaker(textEl || blockEl), speakerEl: null };
}

function extractTextWithoutChrome(blockEl, speakerEl, speakerName) {
  if (!blockEl) return "";
  const speakerIdx = speakerEl ? [...blockEl.querySelectorAll('*')].indexOf(speakerEl) : -1;
  const clone = blockEl.cloneNode(true);
  if (speakerIdx >= 0) {
    const cloneTarget = clone.querySelectorAll('*')[speakerIdx];
    if (cloneTarget) cloneTarget.remove();
  }
  clone.querySelectorAll('button, [role="menu"], [role="listbox"], [role="toolbar"], [aria-hidden="true"], svg, i, img, .google-material-icons, .material-symbols-outlined').forEach(n => n.remove());
  clone.querySelectorAll(SPEAKER_QUERY).forEach(n => n.remove());
  let txt = (clone.textContent || "").trim();
  if (speakerName && speakerName !== "You" && speakerName !== "Participant" && txt.startsWith(speakerName)) {
    txt = txt.slice(speakerName.length).trim();
  }
  return txt;
}

function extractBlockPayload(u) {
  const sEl = u.querySelector(SPEAKER_QUERY);
  const textMatches = [...u.querySelectorAll(TEXT_QUERY)].filter(el => {
    if (isNodeExcluded(el)) return false;
    if (sEl && (el === sEl || sEl.contains(el))) return false;
    // Skip outer container if a child already matched TEXT_QUERY
    let parent = el.parentElement;
    while (parent && parent !== u) {
      if (parent.matches(TEXT_QUERY)) return false;
      parent = parent.parentElement;
    }
    return true;
  });

  const primaryTextEl = textMatches[0] || null;
  const { speaker, speakerEl } = extractSpeakerFromBlock(u, primaryTextEl);
  const filteredMatches = speakerEl
    ? textMatches.filter(el => el !== speakerEl && !speakerEl.contains(el))
    : textMatches;
  let rawText = "";
  if (filteredMatches.length > 0) {
    rawText = filteredMatches.map(el => el.textContent?.trim()).filter(Boolean).join(" ");
  } else {
    rawText = extractTextWithoutChrome(u, speakerEl || sEl, speaker);
  }
  return { speaker, rawText: rawText.trim() };
}

function findCaptionContainers() {
  const seen = new Set();
  const containers = [];
  for (const c of document.querySelectorAll(CONTAINER_QUERY)) {
    if (isNodeExcluded(c)) continue;
    // Avoid picking inner child if an ancestor container is already included
    let ancestor = c.parentElement;
    let nested = false;
    while (ancestor && ancestor !== document.body) {
      if (seen.has(ancestor)) { nested = true; break; }
      ancestor = ancestor.parentElement;
    }
    if (nested) continue;
    seen.add(c);
    containers.push(c);
  }
  if (containers.length > 0) return containers;

  // Structural ARIA fallback if Meet changes classes AND aria-label text
  for (const r of document.querySelectorAll('[role="region"], [aria-live="polite"], [aria-live="assertive"]')) {
    if (isNodeExcluded(r)) continue;
    const label = (r.getAttribute("aria-label") || "").toLowerCase();
    if (/(call controls|chat|people|participant|notification|recording|activities)/i.test(label)) continue;
    if (r.querySelector('input, textarea')) continue;
    if (r.querySelector('.nMcdL, .bj4p3b, .ygicle, .VbkSUe, .bh44bd, .NWpY1d, [jsname="tgaKEf"], [jsname="YSxPC"], img[src*="googleusercontent"]')) {
      containers.push(r);
    }
  }
  return containers;
}

function findUtteranceBlocks(container) {
  const known = [...container.querySelectorAll(BLOCK_SELECTORS)].filter(el => {
    if (isNodeExcluded(el)) return false;
    let p = el.parentElement;
    while (p && p !== container) {
      if (p.matches(BLOCK_SELECTORS)) return false;
      p = p.parentElement;
    }
    return true;
  });
  if (known.length > 0) return known;

  // Structural fallback: group by TEXT_QUERY elements' nearest row wrapper or avatar rows
  const blocks = [];
  const seen = new Set();
  for (const t of container.querySelectorAll(TEXT_QUERY)) {
    if (isNodeExcluded(t)) continue;
    let row = t.closest('div:has(img), [data-sender-name], [data-self-name]') || t.parentElement || t;
    if (row === container) row = t;
    if (row !== container && !seen.has(row) && container.contains(row)) {
      seen.add(row);
      blocks.push(row);
    }
  }
  if (blocks.length > 0) return blocks;

  // Fallback for avatar rows when TEXT_QUERY classes also rotated
  for (const img of container.querySelectorAll('img[src*="googleusercontent"], img[data-iml]')) {
    let row = img.parentElement;
    if (row && row !== container && !row.textContent?.trim() && row.parentElement && row.parentElement !== container) {
      row = row.parentElement;
    }
    if (row && row !== container && container.contains(row) && !isNodeExcluded(row) && !seen.has(row)) {
      seen.add(row);
      blocks.push(row);
    }
  }
  return blocks;
}

function normWord(w) {
  return String(w || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tokenizeWords(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean);
}

function findWordOverlap(leftWords, rightWords) {
  const minLen = Math.min(leftWords.length, rightWords.length);
  let maxOverlap = 0;
  for (let i = 1; i <= minLen; i++) {
    let match = true;
    let nonEmptyCount = 0;
    for (let j = 0; j < i; j++) {
      const w1 = normWord(leftWords[leftWords.length - i + j]);
      const w2 = normWord(rightWords[j]);
      if (!w1 && !w2) continue;
      if (w1 !== w2) { match = false; break; }
      nonEmptyCount++;
    }
    if (match && nonEmptyCount > 0) maxOverlap = i;
  }
  return maxOverlap;
}

function stripCommittedPrefix(domText, committedText) {
  if (!domText || !committedText) return domText;
  const domNorm = domText.toLowerCase();
  const comNorm = committedText.toLowerCase();
  if (domNorm === comNorm) return "";
  if (domNorm.startsWith(comNorm)) {
    return domText.slice(committedText.length).trim();
  }
  const comWords = tokenizeWords(committedText);
  const domWords = tokenizeWords(domText);
  if (comWords.length >= 1 && domWords.length >= comWords.length) {
    let prefixMatch = true;
    for (let i = 0; i < comWords.length; i++) {
      if (normWord(comWords[i]) !== normWord(domWords[i])) { prefixMatch = false; break; }
    }
    if (prefixMatch) return domWords.slice(comWords.length).join(" ");
  }
  const overlap = findWordOverlap(comWords, domWords);
  if (overlap >= 2) {
    return domWords.slice(overlap).join(" ");
  }
  return domText;
}

function mergeScrolledOrRevisedText(prevText, domText) {
  if (!prevText) return domText;
  if (!domText) return prevText;
  if (domText === prevText) return prevText;

  const prevWords = tokenizeWords(prevText);
  const domWords = tokenizeWords(domText);
  const prevNorm = prevWords.map(normWord).filter(Boolean).join(" ");
  const domNorm = domWords.map(normWord).filter(Boolean).join(" ");

  if (!domNorm) return prevText;
  if (prevNorm === domNorm) return domText.length >= prevText.length ? domText : prevText;
  if (domNorm.startsWith(prevNorm)) return domText;
  if (prevNorm.includes(domNorm) && domWords.length <= prevWords.length) {
    let leadMatch = 0;
    const checkN = Math.min(3, domWords.length, prevWords.length);
    for (let i = 0; i < checkN; i++) {
      if (normWord(domWords[i]) === normWord(prevWords[i])) leadMatch++;
    }
    return leadMatch >= Math.min(2, checkN) && domWords.length >= prevWords.length - 1 ? domText : prevText;
  }

  // Same utterance with mid-sentence ASR revision (shared opening words or >=50% word overlap)
  if (prevWords.length >= 2 && domWords.length >= 2) {
    const firstMatch = normWord(prevWords[0]) === normWord(domWords[0]);
    const prevSet = new Set(prevWords.map(normWord).filter(Boolean));
    let shared = 0;
    for (const w of domWords) if (prevSet.has(normWord(w))) shared++;
    const ratio = shared / Math.max(1, Math.min(prevWords.length, domWords.length));
    if (firstMatch && ratio >= 0.5) return domText;
  }

  // Meet trimmed top lines of a long active caption block -> splice overlap seamlessly
  const overlap = findWordOverlap(prevWords, domWords);
  if (overlap >= 2) {
    const rest = domWords.slice(overlap);
    return rest.length > 0 ? `${prevText} ${rest.join(" ")}` : prevText;
  }

  return null;
}

function splitAtSentenceBoundary(text, minLen = 70) {
  const regex = /[.!?]\s+/g;
  let splitIdx = -1;
  let m;
  while ((m = regex.exec(text)) !== null) {
    if (m.index + 1 >= minLen) splitIdx = m.index + 1;
  }
  if (splitIdx > 0 && splitIdx < text.length - 4) {
    return { head: text.slice(0, splitIdx).trim(), tail: text.slice(splitIdx).trim() };
  }
  if (text.length >= 280) {
    const spaceIdx = text.lastIndexOf(" ", 220);
    if (spaceIdx >= minLen) {
      return { head: text.slice(0, spaceIdx).trim(), tail: text.slice(spaceIdx).trim() };
    }
  }
  return null;
}

function extractUnrepeatedText(speaker, newText) {
  if (!newText) return "";
  const history = speakerHistory.get(speaker) || [];
  const now = Date.now();
  const validHistory = history.filter(h => now - h.timestamp < HISTORY_TTL);
  speakerHistory.set(speaker, validHistory);
  const recentSentText = validHistory.map(h => h.text).join(" ");
  if (!recentSentText) return newText;
  if (recentSentText.toLowerCase().includes(newText.toLowerCase())) return "";

  const oldWords = tokenizeWords(recentSentText), newWords = tokenizeWords(newText);
  const maxOverlap = findWordOverlap(oldWords, newWords);
  if (maxOverlap >= 2 || (maxOverlap === 1 && newWords.length <= 2 && oldWords.length >= 1)) {
    return newWords.slice(maxOverlap).join(" ");
  }
  return newText;
}

function safeSendMessage(msg, callback) {
  const api = typeof chrome !== "undefined" && chrome.runtime?.id ? chrome : (typeof browser !== "undefined" && browser.runtime?.id ? browser : null);
  if (!api?.runtime?.id) return false;
  try {
    const res = api.runtime.sendMessage(msg, (resp) => {
      void api.runtime?.lastError;
      if (callback) callback(resp);
    });
    if (res && typeof res.then === "function") {
      res.then(resp => callback && callback(resp)).catch(() => {});
    }
    return true;
  } catch (err) { return false; }
}

function getRowState(el) {
  let st = rowStateMap.get(el);
  if (!st) {
    st = { rowId: getRowId(el), gen: 1, committedText: "" };
    rowStateMap.set(el, st);
  }
  return st;
}

function emitUtteranceChunk(entry, isFinal) {
  const speaker = entry.speaker || "You";
  const text = cleanCaptionText(entry.text);
  if (!isCleanCaption(text)) return;
  if (!isFinal && entry.lastEmittedText === text) return;

  const now = Date.now();
  const curMeetingId = window.meetingId || (typeof meetingId !== "undefined" ? meetingId : null);
  const curStartTime = window.meetingStartTime || (typeof meetingStartTime !== "undefined" ? meetingStartTime : now);
  entry.lastEmittedText = text;

  const sent = safeSendMessage({
    type: "INGEST_CHUNK",
    meetingId: curMeetingId,
    chunk: {
      utteranceId: entry.utteranceId,
      isFinal,
      speaker,
      text,
      timestamp: now,
      timestamp_ms: Math.max(0, now - curStartTime),
      platform: "google_meet",
      source: "dom",
    },
  });
  if (sent && !ccClearedAfterCaption) {
    ccClearedAfterCaption = true;
    try {
      if (chrome?.runtime?.id && chrome?.storage?.local) {
        chrome.storage.local.set({ ccUnavailable: false });
      }
    } catch (e) {}
  }
  if (sent && isFinal) {
    console.log(`[MeetMaxxing] Utterance(${entry.utteranceId}) -> ${speaker}: "${text.slice(0, 80)}"`);
  }
}

function emitInterim(key) {
  const entry = utteranceMap.get(key);
  if (!entry) return;
  entry.interimTimer = null;
  emitUtteranceChunk(entry, false);
}

function flushUtterance(key) {
  const entry = utteranceMap.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  if (entry.interimTimer) clearTimeout(entry.interimTimer);
  utteranceMap.delete(key);

  const speaker = entry.speaker || "You";
  const text = cleanCaptionText(entry.text);
  if (!isCleanCaption(text)) return;

  if (entry.el) {
    const st = getRowState(entry.el);
    st.committedText = st.committedText ? `${st.committedText} ${text}`.trim() : text;
    if (st.committedText.length > 800) st.committedText = st.committedText.slice(-600);
    flushedRowText.set(entry.el, entry.rawSnapshot || text);
    st.gen += 1;
  }

  const now = Date.now();
  if (lastSentText.get(speaker) === text) {
    const lastTs = recentSent.get(`${speaker}||${text}`);
    if (lastTs && now - lastTs < DEDUP_TTL) return;
  }

  const finalText = entry.hasCommittedPrefixCheck ? text : extractUnrepeatedText(speaker, text);
  if (!finalText || finalText.length < 2) { lastSentText.set(speaker, text); return; }

  const diffKey = `${speaker}||${finalText}`;
  const last = recentSent.get(diffKey);
  if (last && now - last < DEDUP_TTL) return;

  for (const [k, t] of recentSent.entries()) {
    if (now - t > DEDUP_TTL) recentSent.delete(k);
  }
  recentSent.set(diffKey, now);
  lastSentText.set(speaker, finalText);

  const hist = speakerHistory.get(speaker) || [];
  hist.push({ text: finalText, timestamp: now });
  speakerHistory.set(speaker, hist);

  entry.text = finalText;
  emitUtteranceChunk(entry, true);
}

function flushAllUtterances() {
  for (const key of [...utteranceMap.keys()]) flushUtterance(key);
}

function trackUtterance(key, speaker, rawText, blockEl) {
  const cleanedDom = cleanCaptionText(rawText);
  if (!cleanedDom) return;
  if (blockEl && flushedRowText.get(blockEl) === cleanedDom) return;

  let st = blockEl ? getRowState(blockEl) : null;
  let activeText = st && st.committedText ? stripCommittedPrefix(cleanedDom, st.committedText) : cleanedDom;
  activeText = cleanCaptionText(activeText);
  if (!activeText) {
    if (blockEl) flushedRowText.set(blockEl, cleanedDom);
    return;
  }

  let existing = utteranceMap.get(key);
  if (existing) {
    const merged = mergeScrolledOrRevisedText(existing.text, activeText);
    if (merged === null) {
      flushUtterance(key);
      existing = null;
      st = blockEl ? getRowState(blockEl) : null;
      activeText = st && st.committedText ? stripCommittedPrefix(cleanedDom, st.committedText) : cleanedDom;
      activeText = cleanCaptionText(activeText);
      if (!activeText) return;
    } else {
      activeText = merged;
    }
  }

  if (!existing) {
    const dedupedStart = extractUnrepeatedText(speaker, activeText);
    if (!dedupedStart || dedupedStart.length < 2) {
      if (blockEl) flushedRowText.set(blockEl, cleanedDom);
      return;
    }
    activeText = dedupedStart;
  }

  if (activeText.length >= MAX_CHARS) {
    const split = splitAtSentenceBoundary(activeText);
    if (split) {
      if (!existing) {
        const uttId = st ? `utt_${st.rowId}_${st.gen}` : `utt_${key}_${Date.now()}`;
        existing = { key, utteranceId: uttId, speaker, text: split.head, rawSnapshot: cleanedDom, el: blockEl || null, timer: null, interimTimer: null, hasCommittedPrefixCheck: true };
        utteranceMap.set(key, existing);
      } else {
        existing.text = split.head;
        existing.rawSnapshot = cleanedDom;
        existing.hasCommittedPrefixCheck = true;
      }
      flushUtterance(key);
      activeText = split.tail;
      existing = null;
      st = blockEl ? getRowState(blockEl) : null;
    } else {
      if (existing) clearTimeout(existing.timer);
      const uttId = existing?.utteranceId || (st ? `utt_${st.rowId}_${st.gen}` : `utt_${key}_${Date.now()}`);
      utteranceMap.set(key, { key, utteranceId: uttId, speaker, text: activeText, rawSnapshot: cleanedDom, el: blockEl || null, timer: null, interimTimer: null, hasCommittedPrefixCheck: true });
      flushUtterance(key);
      return;
    }
  }

  if (existing) {
    if (existing.text === activeText) return;
    clearTimeout(existing.timer);
    existing.speaker = speaker;
    existing.text = activeText;
    existing.rawSnapshot = cleanedDom;
    if (blockEl) existing.el = blockEl;
    existing.timer = setTimeout(() => flushUtterance(key), SILENCE_MS);
    if (!existing.interimTimer) {
      existing.interimTimer = setTimeout(() => emitInterim(key), INTERIM_THROTTLE_MS);
    }
  } else {
    const uttId = st ? `utt_${st.rowId}_${st.gen}` : `utt_${key}_${Date.now()}`;
    const entry = {
      key,
      utteranceId: uttId,
      speaker,
      text: activeText,
      rawSnapshot: cleanedDom,
      el: blockEl || null,
      lastEmittedText: "",
      hasCommittedPrefixCheck: true,
      timer: setTimeout(() => flushUtterance(key), SILENCE_MS),
      interimTimer: null,
    };
    entry.interimTimer = setTimeout(() => emitInterim(key), INTERIM_THROTTLE_MS);
    utteranceMap.set(key, entry);
  }
}

function scanCaptions() {
  const containers = findCaptionContainers();
  for (const c of containers) {
    const blocks = findUtteranceBlocks(c);
    if (blocks.length > 0) {
      for (const u of blocks) {
        const { speaker, rawText } = extractBlockPayload(u);
        if (rawText) {
          const key = `${speaker}::${getRowId(u)}`;
          trackUtterance(key, speaker, rawText, u);
        }
      }
    } else {
      // Last-resort container text read when no blocks or known classes matched
      const fallbackText = extractTextWithoutChrome(c, null, null);
      if (fallbackText && isCleanCaption(cleanCaptionText(fallbackText))) {
        trackUtterance(`container::${getRowId(c)}`, "Participant", fallbackText, c);
      }
    }
  }
}

function checkRemovedForFlush(mutations) {
  for (const m of mutations) {
    if (m.type !== "childList") continue;
    for (const removed of m.removedNodes) {
      if (!(removed instanceof Element)) continue;
      for (const [key, entry] of [...utteranceMap.entries()]) {
        if (entry.el && (removed === entry.el || removed.contains(entry.el))) {
          flushUtterance(key);
        }
      }
    }
  }
}

function onMutation(mutations) {
  checkRemovedForFlush(mutations);
  clearTimeout(scanDebounce);
  scanDebounce = setTimeout(scanCaptions, 200);
}

function attachTargetedCaptionObserver() {
  if (targetedContainerObserver?.target && !targetedContainerObserver.target.isConnected) {
    try { targetedContainerObserver.disconnect(); } catch (e) {}
    targetedContainerObserver = null;
  }
  const container = findCaptionContainers()[0];
  if (!container || container === targetedContainerObserver?.target) return;
  if (targetedContainerObserver) { try { targetedContainerObserver.disconnect(); } catch (e) {} }
  targetedContainerObserver = new MutationObserver(onMutation);
  targetedContainerObserver.observe(container, { subtree: true, childList: true, characterData: true });
  targetedContainerObserver.target = container;
  console.log("[MeetMaxxing] Attached targeted caption container observer");
}

function startCaptionObserver() {
  stopCaptionObserver();
  if (document.body) {
    captionObserver = new MutationObserver((mutations) => {
      attachTargetedCaptionObserver();
      onMutation(mutations);
    });
    // Include characterData on body fallback so in-place streaming updates are never missed if container selector changes
    captionObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    attachTargetedCaptionObserver();
    console.log("[MeetMaxxing] Body caption observer active");
  }
  scanCaptions();
}

function stopCaptionObserver() {
  clearTimeout(scanDebounce);
  flushAllUtterances();
  ccClearedAfterCaption = false;
  if (captionObserver) { try { captionObserver.disconnect(); } catch (e) {} captionObserver = null; }
  if (targetedContainerObserver) { try { targetedContainerObserver.disconnect(); } catch (e) {} targetedContainerObserver = null; }
}

function isCaptionObserverActive() {
  return !!captionObserver;
}

Object.assign(window, {
  findSpeaker, isIgnorePhrase, cleanCaptionText, isCleanCaption, extractUnrepeatedText,
  safeSendMessage, flushUtterance, flushAllUtterances, trackUtterance, scanCaptions, checkRemovedForFlush,
  attachTargetedCaptionObserver, startCaptionObserver, stopCaptionObserver, isCaptionObserverActive, utteranceMap
});
})();
