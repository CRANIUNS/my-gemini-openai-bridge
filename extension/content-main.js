/*
 * content-main.js — runs in the page's MAIN world, i.e. in the same JS context as
 * the Gemini app itself. It is the only place that can (a) drive the composer and
 * (b) read the response stream that the app itself requests.
 *
 * Facts from the capture that shape this design (see docs/protocol.md):
 *
 *   1. Gemini exposes no usable "send" API: the write op carries an opaque ~2 KB
 *      context blob we cannot fabricate, so we type into the real UI and let the
 *      app build the request.
 *   2. Typing into the DOM is NOT enough. `document.execCommand('insertText')`
 *      leaves the text visible in `div.ql-editor` while the editor's own model
 *      stays EMPTY, and the app then submits a turn with no prompt — the stream
 *      opens, no frames ever arrive, and the client hangs until its timeout.
 *      Measured on 2026-12-15: the write POST carried a 2720-char context op and
 *      no text at protobuf 2.9.1. The Quill instance lives on
 *      `rich-textarea.__quill`, and driving it (`setText(prompt, 'user')`) is what
 *      makes the app see the text.
 *   3. Therefore the send is verified on the wire, not in the DOM: a turn counts as
 *      ours only when an outgoing write body actually contains our prompt — its own op
 *      (`2.9.1`), the draft the app embeds in the context op, or, as a last resort, the
 *      literal text (see `GeminiWire.classifyWrite`). That is what keeps a turn typed
 *      by hand from being attributed to a pending API request.
 *
 * The classification decides *attribution*, never whether an answer is delivered: text
 * that arrives before the write proves anything is held and handed over at the end of
 * the turn (with `attribution: 'late'`) instead of being thrown away. A bridge that
 * answers "nothing was sent" while the answer sits on screen is a lost message, and
 * losing an answer is worse than an answer whose attribution is uncertain.
 *
 * This script never talks to the native host: it talks to content-isolated.js over
 * window.postMessage, and the isolated script talks to the service worker.
 */
(function () {
  'use strict';
  if (window.__geminiBridgeMain) return;
  window.__geminiBridgeMain = true;

  var wire = window.GeminiWire;
  if (!wire) return; // lib failed to load; stay inert rather than throw on the page

  var PROCESS_PATH = '/v1/processSession';
  var SEND_SETTLE_MS = 700; // margem para o Angular habilitar o botão de enviar
  var SEND_DEADLINE_MS = 10000; // sem confirmação na rede até aqui => envio falhou
  // Quanto esperar por um turno que abriu o stream sem trazer texto. Não é uma guilhotina
  // de 2 s: o app refaz o envio sozinho quando o write dele falha (protocol.md §4), e essa
  // retentativa abre um stream novo — então a janela é re-armada a cada stream novo e
  // cancelada no instante em que QUALQUER texto chega (ver noteText).
  // Quanto esperar por um turno que abriu o stream sem trazer texto. Medido em 2026-12-21:
  // o primeiro turno em aba recém-aberta respondeu depois dos 8 s anteriores e foi marcado
  // como EMPTY_SUBMIT; 15 s cobre a latência de aquecimento e o retry automático do app.
  var EMPTY_SUBMIT_GRACE_MS = 15000;
  var BUSY_WAIT_MS = 10000; // espera do estado "gerando" residual antes do próximo turno
  var READY_POLL_MS = 2000;
  var IMAGE_MAX_EDGE = 1024; // generated images are downscaled before they travel
  var IMAGE_MAX_B64 = 900000; // keep the native-messaging message under its ~1 MB cap
  var IMAGE_WAIT_MS = 90000; // measured: a real image turn took >87 s to paint (see finalize)

  var nonce = null;
  var pending = null; // { requestId, prompt, snapshot, emitted, held, started, confirmed, ... }
  var lastReady = null;
  // Blob URLs already handed to a client: a late image must not be sent twice when the
  // next turn starts before it becomes readable (finalize frees the slot on purpose).
  var MAX_DELIVERED_IMAGES = 50;
  var deliveredImages = {};
  var deliveredImageList = [];

  function rememberDeliveredImage(src) {
    if (deliveredImages[src]) return;
    deliveredImages[src] = true;
    deliveredImageList.push(src);
    while (deliveredImageList.length > MAX_DELIVERED_IMAGES) {
      delete deliveredImages[deliveredImageList.shift()];
    }
  }

  /* ------------------------------------------------------------------ channel */

  function post(obj) {
    obj.source = 'gemini-bridge-page';
    obj.nonce = nonce;
    window.postMessage(obj, location.origin);
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    var m = ev.data;
    if (!m || m.source !== 'gemini-bridge-ext') return;
    if (m.type === 'hello') {
      // Adopt the nonce even when we already hold one: the isolated relay is
      // re-injected whenever the service worker restarts, and each injection
      // generates a fresh nonce. Holding the stale one would silence the channel in
      // both directions with no error anywhere in the system.
      if (m.nonce !== nonce) {
        nonce = m.nonce;
        announce(true);
      }
      return;
    }
    // A message without our nonce is not from our isolated script: drop it.
    if (!nonce || m.nonce !== nonce) return;
    if (m.type === 'generate') return onGenerate(m);
    if (m.type === 'abort') return onAbort(m);
  });

  var helloTries = 0;
  (function hello() {
    if (nonce || helloTries++ > 20) return;
    post({ type: 'hello' });
    setTimeout(hello, 250);
  })();

  /* ------------------------------------------------------------------ readiness */

  /**
   * Normalization used for every comparison in this file. It lives in the wire library
   * because the write classifier compares the prompt against the same rules: two
   * implementations would drift and confirmation would fail silently.
   */
  function norm(s) {
    return wire.normText(s);
  }

  function editorNode() {
    var sels = [
      'div.ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      '[contenteditable="true"]'
    ];
    for (var i = 0; i < sels.length; i++) {
      var el = document.querySelector(sels[i]);
      if (el) return el;
    }
    return null;
  }

  /** The composer: the editable node plus the Quill instance that owns its model. */
  function composer() {
    var ed = editorNode();
    if (!ed) return null;
    var quill = null;
    for (var n = ed, i = 0; n && i < 4; n = n.parentElement, i++) {
      if (n.__quill) {
        quill = n.__quill;
        break;
      }
    }
    return { ed: ed, quill: quill };
  }

  /** What the editor's model holds — the only text the app will actually submit. */
  function modelText(target) {
    if (target.quill && typeof target.quill.getText === 'function') {
      try {
        return norm(target.quill.getText());
      } catch (e) {
        /* fall through to the DOM */
      }
    }
    return norm(target.ed.innerText || target.ed.textContent);
  }

  function announce(force) {
    var state = { loggedIn: !!editorNode(), url: location.href };
    var key = JSON.stringify(state);
    if (!force && key === lastReady) return;
    lastReady = key;
    post(Object.assign({ type: 'ready' }, state));
  }

  setInterval(function () {
    announce(false);
  }, READY_POLL_MS);
  window.addEventListener('hashchange', function () {
    announce(false);
  });

  /* ------------------------------------------------------------------ turn out */

  function onGenerate(m) {
    if (pending) {
      return post({
        type: 'error',
        requestId: m.requestId,
        code: 'BUSY',
        message: 'a turn is already in flight in this tab'
      });
    }
    if (!composer()) {
      return post({
        type: 'error',
        requestId: m.requestId,
        code: 'NO_EDITOR',
        message: 'Gemini composer not found in this tab (logged out, or a blocking dialog is open)'
      });
    }
    // After a turn ends the UI lingers in its "generating" state for a moment, and
    // this bridge is driven by a FIFO queue, so the next request typically arrives
    // right behind the previous turn. Wait the state out instead of failing.
    if (findStopButton()) return waitForIdle(m);
    startTurn(m);
  }

  /**
   * Wait out the UI's lingering "generating" state, then run the turn.
   *
   * Invariant: this function always answers, exactly once. Returning silently was a
   * real loss — the request stayed open until the host gave up 180 s later, and the
   * client saw a timeout with no clue why.
   */
  function waitForIdle(m) {
    var deadline = Date.now() + BUSY_WAIT_MS;
    (function poll() {
      if (pending) {
        return post({
          type: 'error',
          requestId: m.requestId,
          code: 'BUSY',
          message: 'a turn is already in flight in this tab'
        });
      }
      if (!findStopButton()) return startTurn(m);
      if (Date.now() > deadline) {
        return post({
          type: 'error',
          requestId: m.requestId,
          code: 'BUSY',
          message: 'this tab is generating a response; wait for it to finish before sending'
        });
      }
      setTimeout(poll, 500);
    })();
  }

  function startTurn(m) {
    // Resolved here, not earlier: waiting out the "generating" state can re-render the
    // composer, and a detached node swallows the text without any error.
    var target = composer();
    if (!target) {
      return post({
        type: 'error',
        requestId: m.requestId,
        code: 'NO_EDITOR',
        message: 'Gemini composer not found in this tab (logged out, or a blocking dialog is open)'
      });
    }
    pending = {
      requestId: m.requestId,
      prompt: String(m.prompt == null ? '' : m.prompt),
      snapshot: '',
      emitted: '',
      held: '',
      tagScrub: wire.createTagScrubber ? wire.createTagScrubber() : null,
      started: false,
      confirmed: false,
      foreignWrite: false,
      done: false,
      insertOk: false,
      insertMode: null,
      emptyTimer: null,
      // Images already on screen when the turn began, so we can tell the new one.
      imageBefore: freshBlobImages(null).map(function (img) { return img.src; }),
      image: null,
      finalizing: false
    };
    typePrompt(target, pending.prompt);
    setTimeout(function () {
      sendTurn(target);
    }, SEND_SETTLE_MS);
  }

  /**
   * Put the prompt into the editor's MODEL. Three strategies, best first; each one
   * is verified against the model, never against the DOM — the DOM was exactly what
   * lied in the failure this code exists to prevent.
   */
  function typePrompt(target, prompt) {
    var ed = target.ed;

    // 1. Quill API: the only strategy observed to update the app's own state.
    if (target.quill && typeof target.quill.setText === 'function') {
      try {
        target.quill.setText('', 'user');
        target.quill.insertText(target.quill.getLength() - 1, prompt, 'user');
        pending.insertMode = 'quill';
        pending.insertOk = modelText(target) === norm(prompt);
        if (pending.insertOk) return;
      } catch (e) {
        pending.insertMode = 'quill-failed: ' + (e && e.message ? e.message : e);
      }
    }

    // 2. execCommand: works when the app's editor is a plain contenteditable.
    try {
      ed.focus();
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(ed);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, prompt);
      if (!pending.insertMode) pending.insertMode = 'execCommand';
      pending.insertOk = modelText(target) === norm(prompt);
      if (pending.insertOk) return;
    } catch (e) {
      /* fall through */
    }

    // 3. Last resort: write the DOM and tell the app an input happened. Only works
    //    when the framework reads the DOM on input.
    try {
      ed.textContent = prompt;
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      if (!pending.insertMode) pending.insertMode = 'dom-input-event';
      pending.insertOk = modelText(target) === norm(prompt);
    } catch (e) {
      /* give up below */
    }
  }

  function findSendButton() {
    return findButton(/enviar mensagem|send message|^send$|^enviar$|envoyer|senden|invia/, true);
  }

  function findStopButton() {
    return findButton(/interromper|parar|cancelar geração|stop generating|^stop$|detener|arrêter|stoppen|interrompi/, false);
  }

  function findButton(pattern, wantEnabled) {
    var nodes = document.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').toLowerCase();
      if (!pattern.test(label)) continue;
      if (el.offsetParent === null) continue; // hidden (e.g. left over from another panel)
      var disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
      if (wantEnabled && disabled) continue;
      return el;
    }
    return null;
  }

  function pressEnter(ed) {
    ['keydown', 'keypress', 'keyup'].forEach(function (type) {
      ed.dispatchEvent(
        new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
          composed: true
        })
      );
    });
  }

  function sendTurn(target) {
    if (!pending) return;
    if (!pending.insertOk) {
      return fail(
        'INSERT_FAILED',
        'the prompt never reached the editor model (' + (pending.insertMode || 'unknown') + ')'
      );
    }
    var deadline = Date.now() + SEND_DEADLINE_MS;

    (function attempt() {
      if (!pending || pending.confirmed) return;
      if (Date.now() > deadline) {
        // A bare "it failed" is useless in an unknown UI; ship what the script saw
        // so the next step is a diagnosis, not a guess.
        return fail('SEND_FAILED', diagnoseSend(target));
      }
      // Re-click while unconfirmed: a click can land before Angular is ready, and
      // clicking with an empty model is harmless.
      if (modelText(target).length) {
        var btn = findSendButton();
        if (btn) btn.click();
        else pressEnter(target.ed);
      }
      setTimeout(attempt, SEND_SETTLE_MS);
    })();
  }

  /** What the script can see at failure time: buttons, model text, stream state. */
  function diagnoseSend(target) {
    var labels = [];
    var nodes = document.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < nodes.length && labels.length < 10; i++) {
      var el = nodes[i];
      var label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      if (!label || !/enviar|send|parar|stop|interromper/i.test(label)) continue;
      labels.push(
        label +
          ' [visivel=' + (el.offsetParent !== null) +
          ', disabled=' + (el.disabled || el.getAttribute('aria-disabled') === 'true') + ']'
      );
    }
    return JSON.stringify({
      sendButtonFound: !!findSendButton(),
      stopButtonFound: !!findStopButton(),
      modelTextLen: modelText(target).length,
      modelMatchesPrompt: modelText(target) === norm(pending.prompt),
      streamOpened: !!pending.started,
      editorLabel: target.ed.getAttribute('aria-label') || target.ed.getAttribute('data-placeholder') || null,
      candidateButtons: labels
    });
  }

  function onAbort(m) {
    if (!pending || (m.requestId && m.requestId !== pending.requestId)) return;
    clickStop();
    fail('ABORTED', 'aborted by the client');
  }

  function clickStop() {
    var btn = findStopButton();
    if (!btn) return false;
    try {
      btn.click();
    } catch (e) {
      /* best effort */
    }
    return true;
  }

  /* ------------------------------------------------------------------ images */

  /**
   * A generated image exists in the page only as `img[src^="blob:"]`, and a blob
   * URL is readable by nothing outside this context — hence the capture here.
   */
  function freshBlobImages(before) {
    var seen = before || [];
    var out = [];
    var imgs = document.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var src = imgs[i].src || '';
      if (src.indexOf('blob:') === 0 && seen.indexOf(src) === -1) out.push(imgs[i]);
    }
    return out;
  }

  /** Canvas export, downscaled; a PNG too large to travel is re-encoded as JPEG. */
  function exportImage(img) {
    try {
      var w = img.naturalWidth || img.width;
      var h = img.naturalHeight || img.height;
      if (!w || !h) return Promise.resolve(null);
      var scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(w, h));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      var png = canvas.toDataURL('image/png');
      var dataUrl = png.length <= IMAGE_MAX_B64 ? png : canvas.toDataURL('image/jpeg', 0.85);
      if (dataUrl.length > IMAGE_MAX_B64) return Promise.resolve(null);
      var parts = /^data:([^;]+);base64,(.*)$/.exec(dataUrl);
      return Promise.resolve(parts ? { mime: parts[1], base64: parts[2] } : null);
    } catch (e) {
      // Unreadable canvas or a decode failure. Never fatal: see captureGeneratedImage.
      return Promise.resolve(null);
    }
  }

  /**
   * Best-effort read of a newly generated image. Resolves null on anything odd —
   * a missing image must never cost the caller the answer it already has.
   */
  function captureGeneratedImage(before, deadline) {
    return new Promise(function (resolve) {
      (function poll() {
        var fresh = freshBlobImages(before).filter(function (img) {
          return !deliveredImages[img.src];
        });
        var img = fresh[fresh.length - 1];
        if (img && (img.naturalWidth || img.complete)) {
          return exportImage(img).then(function (out) {
            // Claimed either way: an image the canvas refuses will not become readable
            // for the turn that comes after this one.
            rememberDeliveredImage(img.src);
            resolve(out);
          });
        }
        if (Date.now() > deadline) return resolve(null);
        setTimeout(poll, 300);
      })();
    });
  }

  /* ------------------------------------------------------------------ turn in */

  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try {
      if (typeof url === 'string' && url.indexOf(PROCESS_PATH) >= 0) {
        this.__gb = {
          url: url,
          // only the long-poll GET carries the turn; the POSTs are handshake/write
          stream: /RID=rpc/.test(url) || /TYPE=xmlhttp/.test(url),
          pos: 0,
          owner: null, // requestId this stream belongs to (see send)
          done: false
        };
      }
    } catch (e) {
      /* never break the page's own request */
    }
    return open.apply(this, arguments);
  };

  /**
   * The body of a write, whatever shape the app hands XHR. Captures so far are strings,
   * but URLSearchParams and FormData produce the same text and used to be skipped —
   * which silently made the turn unconfirmable, i.e. a lost answer.
   */
  function bodyText(body) {
    if (typeof body === 'string') return body;
    if (body == null) return '';
    try {
      return String(body);
    } catch (e) {
      return '';
    }
  }

  var send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (body) {
    var st = this.__gb;
    if (st) {
      if (st.stream) {
        // Bind the stream to the turn that is open when the app opens it: two streams
        // can be alive at once (the app retries by itself) and there is one `pending`,
        // so without the binding a late frame would be read as the next turn's answer.
        st.owner = pending ? pending.requestId : null;
        if (pending) {
          if (!pending.started) {
            pending.started = true;
            post({ type: 'started', requestId: pending.requestId });
          }
          // Re-arm on every new stream instead of failing the first one: the write that
          // proves the turn ours may still be in flight, and the app's own retry opens
          // another stream (docs/protocol.md §4).
          if (!pending.confirmed) armEmptySubmitCheck();
        }
      } else {
        var text = bodyText(body);
        if (pending && text.indexOf('___data__') >= 0) inspectWriteBody(text);
      }
      var xhr = this;
      var onData = function () {
        if (!st.stream || st.done) return;
        if (!pending && (!st.owner || st.reportedLate)) return;
        try {
          consume(xhr, st);
        } catch (e) {
          if (pending) fail('DECODE_ERROR', 'failed to decode the Gemini stream: ' + (e && e.message ? e.message : e));
        }
      };
      this.addEventListener('progress', onData);
      this.addEventListener('readystatechange', onData);
      this.addEventListener('load', onData);
      this.addEventListener('loadend', onData);
    }
    return send.apply(this, arguments);
  };

  /**
   * Read an outgoing write body and decide whether it carries OUR prompt. The evidence
   * order lives in the wire library so it can be unit tested against a real captured
   * POST (tests/wire.test.js) instead of being a rule nobody can verify.
   */
  function inspectWriteBody(text) {
    var p = pending;
    if (!p) return;
    var verdict = wire.classifyWrite(text, p.prompt);
    if (verdict.own) return confirmOwnTurn(p);
    // Text we can read that is not ours: someone is using this composer too. Only a
    // *readable* other prompt counts — the app's own confirm POST carries no text.
    if (verdict.other) p.foreignWrite = true;
  }

  /**
   * The wire proved this write is ours. Anything held while the attribution was unknown
   * is released first: the client must never receive a tail without its head. That is
   * exactly the shape of the app's own retry — the first stream can open before the write
   * that proves the turn, and by then text may already have arrived.
   */
  function confirmOwnTurn(p) {
    p.confirmed = true;
    clearTimeout(p.emptyTimer);
    p.emptyTimer = null;
    if (p.held) {
      var held = p.held;
      p.held = '';
      p.emitted += held;
      var out = p.tagScrub ? p.tagScrub.push(held) : held;
      if (out) post({ type: 'delta', requestId: p.requestId, text: out });
    }
  }

  /**
   * Text arrived. A confirmed turn streams live; an unconfirmed one holds its text so a
   * foreign answer can never be streamed, and hands it over at the end of the turn.
   * Either way, text cancels the empty-turn timer: from here on there is something to
   * deliver, and failing the request would lose a message the user can see on screen.
   */
  function noteText(p, delta) {
    if (!p.confirmed) {
      p.held += delta;
      clearTimeout(p.emptyTimer);
      p.emptyTimer = null;
      return;
    }
    p.emitted += delta;
    var out = p.tagScrub ? p.tagScrub.push(delta) : delta;
    if (out) post({ type: 'delta', requestId: p.requestId, text: out });
  }

  function armEmptySubmitCheck() {
    if (!pending || pending.confirmed) return;
    clearTimeout(pending.emptyTimer);
    pending.emptyTimer = setTimeout(function () {
      if (!pending || pending.confirmed) return;
      failTurn(
        pending,
        pending.foreignWrite ? 'FOREIGN_TURN' : 'EMPTY_SUBMIT',
        pending.foreignWrite
          ? 'another message was submitted in this tab while the request was pending'
          : 'the app opened a turn with no text: the prompt never reached the editor model'
      );
    }, EMPTY_SUBMIT_GRACE_MS);
  }

  function consume(xhr, st) {
    // Late answer after EMPTY_SUBMIT/timeout detached `pending`: emit one delta so
    // background.js records it in /health.drops (unsolicitedTurns) instead of vanishing.
    if (!pending) {
      if (!st.owner || st.reportedLate) return;
      if (xhr.readyState < 3) return;
      if (xhr.responseType && xhr.responseType !== 'text') return;
      var lateText;
      try {
        lateText = xhr.responseText;
      } catch (e) {
        return;
      }
      if (!lateText || lateText.length <= st.pos) return;
      var lateOut = wire.parseFrames(lateText, st.pos);
      st.pos = lateOut.consumido;
      for (var li = 0; li < lateOut.frames.length; li++) {
        var lateTurn = wire.extractTurn(lateOut.frames[li].blob);
        if (lateTurn && typeof lateTurn.text === 'string' && lateTurn.text.length > 0) {
          st.reportedLate = true;
          post({ type: 'delta', requestId: st.owner, text: lateTurn.text });
          return;
        }
      }
      return;
    }
    // Frames belong to the turn that opened this stream, and text is read whether or
    // not the write already proved it ours (see noteText): holding it is safe, dropping
    // it is not.
    if (st.owner !== pending.requestId) return;
    if (xhr.readyState < 3) return;
    if (xhr.responseType && xhr.responseType !== 'text') return;
    var text;
    try {
      text = xhr.responseText;
    } catch (e) {
      return; // responseType forbids it; nothing we can do
    }
    if (!text || text.length <= st.pos) return;

    var out = wire.parseFrames(text, st.pos);
    st.pos = out.consumido;

    for (var i = 0; i < out.frames.length; i++) {
      if (!pending) return; // finished/aborted while iterating
      var turn = wire.extractTurn(out.frames[i].blob);
      if (!turn) continue;
      if (typeof turn.text === 'string') {
        var delta = wire.diffText(pending.snapshot, turn.text);
        pending.snapshot = turn.text;
        if (delta) noteText(pending, delta);
      }
      if (turn.convId) pending.convId = turn.convId;
      if (turn.responseId) pending.responseId = turn.responseId;
      if (turn.candidateId) pending.candidateId = turn.candidateId;
      if (wire.isFinal(turn)) return finalize();
    }

    if (xhr.readyState === 4) {
      // Stream closed with no explicit end flag: accept what we have, but only if it
      // has text. An empty turn must fail loudly.
      st.done = true;
      return finalize();
    }
  }

  /**
   * The turn is over: give a generated image a moment to be readable, then report.
   *
   * Only image turns pay this latency, and the model flags them itself with the
   * `image_generation_content` placeholder it writes in the text, so a plain text
   * answer resolves immediately instead of always waiting. A text answer is
   * therefore never delayed by this, and the wait here is bounded by the 90 s
   * measured for a real image turn: returning the text without its image because we
   * gave up too early is the worse failure, and the client did ask for a picture.
   *
   * Alternative considered and deliberately not taken: report the turn immediately
   * and serve the image later from a URL known in advance (keyed by requestId, with
   * the host holding the request open until the bytes arrive). It removes the wait,
   * but it turns one invariant — "the text we hand over has a working image URL" —
   * into a resource that is 404 until it is not, which costs a retry the browser
   * does not do for an <img>.
   */
  function finalize() {
    var p = pending;
    if (!p || p.finalizing) return;
    // Detach the turn from the tab NOW. The host queue is FIFO, and this image wait can
    // last 90 s: holding the slot would make the next request fail with BUSY on a tab
    // that is not generating anything anymore. Everything the wait needs lives in `p`.
    pending = null;
    p.finalizing = true;
    clearTimeout(p.emptyTimer);
    p.emptyTimer = null;
    var flagsImage = /image_generation_content/.test(p.emitted + p.held + (p.snapshot || ''));
    var deadline = Date.now() + (flagsImage ? IMAGE_WAIT_MS : 0);
    captureGeneratedImage(p.imageBefore, deadline).then(function (image) {
      p.image = image;
      finish(p);
    });
  }

  /**
   * Report the turn. What was delivered is decided by what arrived, never by how
   * confident the attribution got:
   *   - any text (streamed or held) is delivered, flagged when the wire never proved it
   *     was ours — an answer on screen that the bridge answers "nothing was sent" about
   *     is a lost message, the failure this file exists to prevent;
   *   - no text at all is the loud failure, and the code says which of the three cases it
   *     was: someone else's turn, our prompt never reaching the editor, or an empty turn.
   */
  function finish(p) {
    if (p.done) return;
    p.done = true;
    if (p.confirmed && p.tagScrub) {
      var flushed = p.tagScrub.flush();
      if (flushed) post({ type: 'delta', requestId: p.requestId, text: flushed });
    }
    // The two plausible server semantics are "snapshot of the whole answer" and
    // "pure delta". We cannot tell them apart from a short answer, so we keep both
    // interpretations and hand over the longer one: in snapshot mode both are
    // equal, in delta mode the concatenation is the whole answer.
    var joined = p.emitted + p.held;
    var source = joined.length >= (p.snapshot || '').length ? joined : p.snapshot;
    var full = wire.enhanceImageLinks(wire.cleanInternalTags(source));
    if (!full) {
      if (p.foreignWrite) {
        return post({
          type: 'error',
          requestId: p.requestId,
          code: 'FOREIGN_TURN',
          message:
            'another message was submitted in this tab while the request was pending; its answer stays in the tab'
        });
      }
      if (!p.confirmed) {
        return post({
          type: 'error',
          requestId: p.requestId,
          code: 'EMPTY_SUBMIT',
          message: 'the app opened a turn with no text: the prompt never reached the editor model'
        });
      }
      return post({
        type: 'error',
        requestId: p.requestId,
        code: 'EMPTY_RESPONSE',
        message: 'Gemini produced an empty turn (quota exhausted, blocked prompt, or a hard failure)'
      });
    }
    post({
      type: 'done',
      requestId: p.requestId,
      text: full,
      // How the turn was matched to this request: 'wire' = a write body carried the
      // prompt, 'late' = text arrived and no write was ever seen carrying it. Travels to
      // the host's meta, so an intermittent matching failure stays visible afterwards
      // instead of being an invisible near-miss.
      attribution: p.confirmed ? 'wire' : 'late',
      image: p.image || null,
      conversationId: p.convId || null,
      responseId: p.responseId || null,
      candidateId: p.candidateId || null
    });
  }

  function fail(code, message) {
    if (!pending) return;
    failTurn(pending, code, message);
  }

  /** Report a failure and detach the turn: exactly one report per request, ever. */
  function failTurn(p, code, message) {
    if (p.done) return;
    p.done = true;
    if (pending === p) pending = null;
    clearTimeout(p.emptyTimer);
    p.emptyTimer = null;
    post({ type: 'error', requestId: p.requestId, code: code, message: message });
  }
})();
