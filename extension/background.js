/*
 * background.js — service worker: native-messaging client plus the only component
 * that knows about tabs.
 *
 * Responsibilities kept deliberately thin:
 *   - keep one native messaging port to the local host (com.vibe.gemini_bridge);
 *   - route one generate/abort at a time to the right Gemini tab;
 *   - forward started/delta/done/error back, as a *projected* copy of the tab message;
 *   - make sure the content scripts are present even in tabs that were loaded
 *     before the extension was installed (that is what `scripting` is for).
 *
 * Ordering is NOT enforced here: the native host owns the FIFO queue, so a single
 * bug in the worker cannot reorder two clients' turns.
 *
 * Two rules exist because of measured losses and are not negotiable:
 *
 *   1. The request is registered BEFORE the tab is told about it. The tab can answer
 *      inside the same tick (a busy tab answers immediately), and a message that
 *      arrives before its entry exists is indistinguishable from foreign traffic — it
 *      was dropped, and the client then waited 180 s for a turn that had already failed.
 *   2. Tab messages are never forwarded raw. They are page-controlled data crossing
 *      into the host's protocol, so they are projected onto an allowlist of fields and
 *      capped in size. This is also what keeps the page's own `source`/`nonce`
 *      bookkeeping out of the host's wire format.
 *
 * Discards are still discards: every message this worker refuses is counted by reason
 * (`stats`) and logged, and the counters ride along on `hello`/`ping`, so /health can
 * always answer "did the bridge throw something away?" with a number.
 */
'use strict';

const HOST_NAME = 'com.vibe.gemini_bridge';
const GEMINI_TAB_MATCH = 'https://gemini.google.com/*';
const REQUEST_TIMEOUT_MS = 200000; // host's own timeout (180s) should fire first
const PING_INTERVAL_MIN = 0.5;
const MAX_REQUEST_ID = 64;
const MAX_PROMPT_CHARS = 200000; // the host also limits the request body; this protects the tab
const MAX_ERROR_CHARS = 2000;
const MAX_IMAGE_B64 = 1000000;
const IMAGE_MIME_RE = /^image\/(png|jpeg|webp)$/;
const ID_FIELD_MAX = 128;

let port = null;
const active = new Map(); // requestId -> { tabId, timer }
let lastReady = null;
let lastTabId = null;
let reconnectDelay = 2000;
const MAX_RECONNECT_DELAY = 30000;
const hello = { acked: false, attempts: 0, timer: null };

const stats = {
  droppedNoEntry: 0, // traffic for a request that is not live (late, duplicate, unsolicited)
  droppedForeignTab: 0, // traffic from a Gemini tab that did not get this request
  droppedBadShape: 0, // a message that failed validation (or was too large) on the way out
  unsolicitedTurns: 0 // subset of droppedNoEntry that carried answer text: nobody asked for it
};

/* --------------------------------------------------------------- native port */

function sendToHost(msg) {
  if (!port) connectHost();
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch (e) {
    port = null;
    return false;
  }
}

function connectHost() {
  if (port) return port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    port = null;
    return null;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError;
    const why = err ? err.message : 'host closed the pipe';
    console.warn('[gemini-bridge] native host disconnected:', why);
    port = null;
    failAll('HOST_DISCONNECTED', 'local bridge host is not running: ' + why);
    // Reconnect eagerly with bounded exponential backoff so a missing host does not spin.
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
    setTimeout(connectHost, delay);
  });
  if (lastReady) sendToHost(lastReady);
  announceHello();
  return port;
}

/**
 * Announce the link itself, not the tab state: /health must be able to say "the
 * extension is talking to the host" even with no Gemini tab open.
 *
 * Retried until the host answers with `welcome`, because a message posted to a
 * native port from a service worker's startup path can be dropped with no error
 * (observed: the port is created, postMessage returns, nothing ever arrives — while a
 * message sent later from an event handler goes through). Without the ack there is no
 * way to tell "delivered" from "silently swallowed".
 */
function announceHello() {
  clearTimeout(hello.timer);
  hello.acked = false;
  hello.attempts = 0;

  const send = () => {
    if (hello.acked) return;
    if (hello.attempts++ >= 6) {
      console.warn('[gemini-bridge] the host never acknowledged the handshake');
      return;
    }
    sendToHost({ type: 'hello', version: chrome.runtime.getManifest().version, at: Date.now(), stats: snapshotStats() });
    hello.timer = setTimeout(send, 400);
  };
  send();
}

function snapshotStats() {
  return Object.assign({ at: Date.now() }, stats);
}

function failAll(code, message) {
  for (const [requestId, entry] of active) {
    clearTimeout(entry.timer);
    active.delete(requestId);
    chrome.tabs.sendMessage(entry.tabId, { type: 'abort', requestId }).catch(() => {});
    // The host process is gone; nothing to notify on the wire.
  }
  return { code, message };
}

function onHostMessage(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'ping') return void sendToHost({ type: 'pong', at: Date.now(), stats: snapshotStats() });
  if (msg.type === 'welcome') {
    hello.acked = true;
    reconnectDelay = 2000;
    clearTimeout(hello.timer);
    console.info('[gemini-bridge] native host ' + (msg.hostVersion || '?') + ' connected');
    return;
  }
  if (msg.type === 'generate') return void handleGenerate(msg);
  if (msg.type === 'abort') return void handleAbort(msg);
}

/* ------------------------------------------------------------------- routing */

async function pickGeminiTab() {
  const tabs = await chrome.tabs.query({ url: GEMINI_TAB_MATCH });
  const usable = tabs.filter((t) => !t.discarded);
  if (!usable.length) return null;
  // Sticky on purpose: the web channel belongs to a conversation, so hopping between two
  // open Gemini tabs would send consecutive FIFO turns to different conversations.
  const sticky = usable.find((t) => t.id === lastTabId);
  if (sticky) return sticky;
  return (
    usable.find((t) => t.active) ||
    usable.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0]
  );
}

async function ensureInjected(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    return;
  } catch (e) {
    // Tab predates the extension (or the worker lost its content scripts on an
    // extension reload): inject the same two worlds the manifest declares.
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      files: ['lib/gemini-wire.js', 'content-main.js']
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      files: ['content-isolated.js']
    });
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
  }
}

function hostError(requestId, code, message) {
  sendToHost({ type: 'error', requestId, code, message });
}

async function handleGenerate(msg) {
  const requestId = msg && typeof msg.requestId === 'string' ? msg.requestId : '';
  const prompt = msg && typeof msg.prompt === 'string' ? msg.prompt : null;
  if (!requestId || requestId.length > MAX_REQUEST_ID || prompt === null) {
    return hostError(requestId || 'unknown', 'BAD_MESSAGE', 'generate requires a requestId and a string prompt');
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return hostError(requestId, 'BAD_MESSAGE', 'prompt over ' + MAX_PROMPT_CHARS + ' characters');
  }
  // The host serialises turns, so a duplicate id means the host is confused about its own
  // state; answering it is the only safe move (the alternative is two turns in one tab).
  if (active.has(requestId)) {
    return hostError(requestId, 'BUSY', 'this requestId is already in flight');
  }
  const tab = await pickGeminiTab();
  if (!tab) {
    return hostError(
      requestId,
      'NO_TAB',
      'no usable Gemini tab: open https://gemini.google.com/app and sign in'
    );
  }
  const timer = setTimeout(() => {
    active.delete(requestId);
    chrome.tabs.sendMessage(tab.id, { type: 'abort', requestId }).catch(() => {});
    sendToHost({
      type: 'error',
      requestId,
      code: 'TIMEOUT',
      message: 'the tab never finished the turn'
    });
  }, REQUEST_TIMEOUT_MS);
  // Reserve before dispatch (rule 1 in the header): the tab may answer while we are still
  // awaited on sendMessage, and that answer must already have an owner.
  active.set(requestId, { tabId: tab.id, timer });
  try {
    await ensureInjected(tab.id);
    await chrome.tabs.sendMessage(tab.id, { type: 'generate', requestId, prompt });
  } catch (e) {
    clearTimeout(timer);
    active.delete(requestId);
    return hostError(
      requestId,
      'NO_TAB',
      'Gemini tab is not reachable: ' + (e && e.message ? e.message : e)
    );
  }
  lastTabId = tab.id;
}

async function handleAbort(msg) {
  const entry = msg && active.get(msg.requestId);
  if (!entry) return;
  clearTimeout(entry.timer);
  active.delete(msg.requestId);
  try {
    await chrome.tabs.sendMessage(entry.tabId, { type: 'abort', requestId: msg.requestId });
  } catch (e) {
    /* tab gone; the host's own timeout covers it */
  }
}

/* ------------------------------------------------- messages from the tab side */

/**
 * Project a page-controlled message onto the host protocol. Field by field: the host's
 * wire format is a contract, and the page supplies the input, so nothing travels raw.
 * Returns null when the message cannot be represented.
 */
function projectTurnMessage(msg) {
  const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
  if (!requestId || requestId.length > MAX_REQUEST_ID) return null;
  const out = { type: msg.type, requestId };

  if (msg.type === 'started') return out;

  if (msg.type === 'delta' || msg.type === 'done') {
    out.text = typeof msg.text === 'string' ? msg.text : '';
  } else if (msg.type === 'error') {
    out.code = String(msg.code == null ? 'UNKNOWN' : msg.code).slice(0, MAX_REQUEST_ID);
    out.message = String(msg.message == null ? '' : msg.message).slice(0, MAX_ERROR_CHARS);
  }

  if (msg.type !== 'done') return out;

  out.attribution = msg.attribution === 'late' ? 'late' : 'wire';
  for (const key of ['conversationId', 'responseId', 'candidateId']) {
    out[key] = typeof msg[key] === 'string' ? msg[key].slice(0, ID_FIELD_MAX) : null;
  }
  const image = msg.image;
  if (image && typeof image.base64 === 'string' && IMAGE_MIME_RE.test(String(image.mime || '')) && image.base64.length <= MAX_IMAGE_B64) {
    out.image = { mime: image.mime, base64: image.base64 };
  } else {
    out.image = null;
  }
  return out;
}

/**
 * Refuse a tab message, but never in silence: count it by reason, log the essentials, and
 * say whether it carried text (that is the "an answer appeared and nobody was asking for
 * it" case, which has to be visible from /health rather than from a stuck client).
 */
function dropTurn(reason, msg) {
  stats[reason]++;
  const text = typeof msg.text === 'string' ? msg.text : '';
  const carriesText = (msg.type === 'done' || msg.type === 'delta') && text.length > 0;
  if (carriesText) stats.unsolicitedTurns++;
  console.warn(
    '[gemini-bridge] dropped ' +
      reason +
      ': ' +
      msg.type +
      ' ' +
      (msg.requestId || '?') +
      (carriesText ? ' (' + text.length + ' chars of answer text)' : '')
  );
}

function routeTurn(msg, tab) {
  if (typeof msg.requestId !== 'string') return dropTurn('droppedBadShape', msg);
  const entry = active.get(msg.requestId);
  // Not ours: traffic from a turn the app produced on its own (it re-does a failed
  // submission by itself, docs/protocol.md §4), a duplicate answer, or a late message for
  // a request the host already settled. Refusing is right; refusing silently was the bug.
  if (!entry) return dropTurn('droppedNoEntry', msg);
  // Only the tab that received this request may answer for it.
  if (entry.tabId !== tab.id) return dropTurn('droppedForeignTab', msg);

  if (msg.type === 'done' || msg.type === 'error') {
    clearTimeout(entry.timer);
    active.delete(msg.requestId);
  }
  const projected = projectTurnMessage(msg);
  if (!projected) return dropTurn('droppedBadShape', msg);
  sendToHost(projected);
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg.type !== 'string') return;
  const tab = sender.tab;
  const fromTab = tab && tab.url && tab.url.startsWith('https://gemini.google.com/');
  if (!fromTab) {
    respond({ ok: false, error: 'not a Gemini tab' });
    return true;
  }

  switch (msg.type) {
    case 'ready':
      lastReady = {
        type: 'ready',
        tabId: tab.id,
        loggedIn: !!msg.loggedIn,
        url: msg.url || tab.url
      };
      if (port) sendToHost(lastReady);
      break;
    case 'started':
    case 'delta':
    case 'done':
    case 'error':
      routeTurn(msg, tab);
      break;
    default:
      break;
  }
  respond({ ok: true });
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [requestId, entry] of active) {
    if (entry.tabId !== tabId) continue;
    clearTimeout(entry.timer);
    active.delete(requestId);
    sendToHost({
      type: 'error',
      requestId,
      code: 'TAB_CLOSED',
      message: 'the Gemini tab was closed mid-turn'
    });
  }
});

/* ------------------------------------------------------------------ lifecycle */

chrome.runtime.onInstalled.addListener(() => connectHost());
chrome.runtime.onStartup.addListener(() => connectHost());
chrome.alarms.create('keepalive', { periodInMinutes: PING_INTERVAL_MIN });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'keepalive') return;
  if (!connectHost()) return;
  // A message on the port resets the worker's idle timer, so a request can outlive
  // the 30s service-worker idle window without dying mid-turn. The counters ride along,
  // which keeps /health honest without extra traffic.
  sendToHost({ type: 'ping', at: Date.now(), stats: snapshotStats() });
});

connectHost();
