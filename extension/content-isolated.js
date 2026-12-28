/*
 * content-isolated.js — the only bridge between the page world and the extension.
 *
 * MV3 splits a tab into worlds that cannot touch each other's objects: a MAIN-world
 * script sees the app but has no chrome.* APIs; an ISOLATED-world script has
 * chrome.* but cannot see the app's JS objects. window.postMessage crosses that
 * boundary, so this script is deliberately dumb: relay, with one gate.
 *
 * The gate is a nonce. Anything running in the page can postMessage on the same
 * window, so we refuse MAIN-world messages that do not echo the nonce we generated
 * when our world started. It does not make the channel secret (a page script can
 * read the handshake), but it keeps unrelated traffic and other extensions' noise
 * out of the bridge. See README "Threat model" for what this does and does not buy.
 */
(function () {
  'use strict';
  if (window.__geminiBridgeIsolated) return;
  window.__geminiBridgeIsolated = true;

  var nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);

  function toPage(obj) {
    obj.source = 'gemini-bridge-ext';
    obj.nonce = nonce;
    window.postMessage(obj, location.origin);
  }

  // Announce proactively: the MAIN script may have started before us.
  toPage({ type: 'hello' });

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var m = ev.data;
    if (!m || m.source !== 'gemini-bridge-page') return;
    if (m.type === 'hello') {
      toPage({ type: 'hello' });
      return;
    }
    if (m.nonce !== nonce) return;

    // Forward to the service worker; the worker owns request validation. A closed
    // (no receiver) service worker answers lastError, so swallow it.
    try {
      chrome.runtime.sendMessage(m, function () {
        if (chrome.runtime.lastError) {
          /* service worker asleep/changed: its own reconnect handles this */
        }
      });
    } catch (e) {
      /* extension context invalidated (reload/update): nothing to do */
    }
  });

  chrome.runtime.onMessage.addListener(function (msg, sender, respond) {
    if (!msg || !msg.type) return;
    if (msg.type === 'ping') {
      respond({ ok: true, url: location.href });
      return true;
    }
    if (msg.type === 'generate' || msg.type === 'abort') toPage(msg);
    respond({ ok: true });
    return true;
  });
})();
