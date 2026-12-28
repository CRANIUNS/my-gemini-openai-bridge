/*
 * probe-image.js — observe how the Gemini tab represents a generated image.
 *
 * Answers, with evidence, the questions the image feature depends on:
 *   1. does the text the channel carries mention the image at all (and how)?
 *   2. where do the actual bytes live in the page (blob URL? canvas? <img>)?
 *   3. can a content script read those bytes (canvas export allowed)?
 *   4. how large is the image (does it fit one native-messaging message)?
 *
 * Usage:
 *   node tools/capture/probe-image.js "gere uma imagem de um gato" [--timeout 90000]
 *
 * Needs the capture browser with --remote-debugging-port=9222 (see README) and a
 * signed-in Gemini tab. Writes the raw stream bodies to /tmp/probe-image-frames.json
 * for tools/capture/analyze.js.
 */
'use strict';

const fs = require('node:fs');

const CDP = 'http://127.0.0.1:9222';
const OUT = '/tmp/probe-image-frames.json';

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const listeners = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
        return;
      }
      for (const fn of listeners) fn(msg);
    });
    ws.addEventListener('open', () =>
      resolve({
        call(method, params) {
          return new Promise((res, rej) => {
            const myId = ++id;
            pending.set(myId, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id: myId, method, params }));
          });
        },
        on(fn) {
          listeners.push(fn);
        },
        close: () => ws.close()
      })
    );
    ws.addEventListener('error', reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function evaluate(cdp, expression) {
  const r = await cdp.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception || {}).description);
  return r.result.value;
}

/** Type into the composer through the editor model, then press send. */
const DRIVE = `(async function () {
  // A turn already running replaces the send button with "Parar resposta": typing
  // then is pointless, so wait it out (the bridge has the same constraint).
  const stopFind = () => [...document.querySelectorAll('button,[role="button"]')]
    .find((e) => /interromper|parar resposta|stop generating|^stop$/i.test(e.getAttribute('aria-label') || '') && e.offsetParent !== null);
  for (let i = 0; i < 60 && stopFind(); i++) await new Promise((r) => setTimeout(r, 1000));
  const rt = document.querySelector('rich-textarea');
  const q = rt && rt.__quill;
  if (!q || typeof q.setText !== 'function') return 'NO_QUILL';
  q.setText('', 'user');
  q.insertText(q.getLength() - 1, %PROMPT%, 'user');
  if (q.getText().trim() !== %PROMPT_RAW%) return 'INSERT_MISMATCH: ' + q.getText().slice(0, 40);
  const find = (re) => [...document.querySelectorAll('button,[role="button"]')]
    .find((e) => re.test(e.getAttribute('aria-label') || e.getAttribute('title') || '')
      && e.offsetParent !== null
      && e.disabled !== true
      && e.getAttribute('aria-disabled') !== 'true');
  for (let i = 0; i < 20; i++) {
    const b = find(/enviar mensagem|send message|^send$|^enviar$/i);
    if (b) { b.click(); return 'CLICKED'; }
    const ed = document.querySelector('div.ql-editor[contenteditable="true"]');
    if (ed) ['keydown','keypress','keyup'].forEach((t) => ed.dispatchEvent(new KeyboardEvent(t,
      { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true })));
    await new Promise((r) => setTimeout(r, 500));
  }
  return 'NO_SEND_BUTTON: ' + JSON.stringify([...document.querySelectorAll('button,[role="button"]')]
    .map((e) => ({ l: (e.getAttribute('aria-label') || e.getAttribute('title') || '').slice(0, 30), d: e.disabled === true || e.getAttribute('aria-disabled') === 'true', v: e.offsetParent !== null }))
    .filter((e) => e.l));
})()`;

/** What the page has for images right now, and whether we can read the bytes. */
const INSPECT = `(async function () {
  const imgs = [...document.querySelectorAll('img')].filter((i) => (i.src || '').indexOf('blob:') === 0);
  const canvases = [...document.querySelectorAll('canvas')];
  const report = { blobImages: imgs.length, canvases: canvases.length, images: [] };
  for (const img of imgs.slice(-3)) {
    const entry = {
      src: img.src.slice(0, 90),
      natural: img.naturalWidth + 'x' + img.naturalHeight,
      alt: (img.getAttribute('alt') || '').slice(0, 60),
      classes: (img.className || '').slice(0, 80),
      container: (img.closest('div') || {}).outerHTML ? img.closest('div').outerHTML.slice(0, 300) : null
    };
    try {
      const c = document.createElement('canvas');
      const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
      const scale = Math.min(1, 1024 / Math.max(w, h));
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const png = c.toDataURL('image/png');
      const jpg = c.toDataURL('image/jpeg', 0.85);
      entry.canvas = { pngB64: png.length, jpgB64: jpg.length, scaled: c.width + 'x' + c.height };
    } catch (e) {
      entry.canvas = { error: String((e && e.message) || e) };
    }
    report.images.push(entry);
  }
  const text = document.body ? document.body.innerText : '';
  const m = text.match(/image_generation_content\\/[^\\s)]+/);
  report.placeholderInDom = m ? m[0] : null;
  // Every blob src, so the caller can tell a NEW image from one already on screen.
  report.blobSrcs = imgs.map((i) => i.src);
  const links = [...document.querySelectorAll('a[href],img[src]')]
    .map((e) => e.getAttribute('href') || e.getAttribute('src'))
    .filter((u) => u && u.indexOf('image_generation_content') !== -1);
  report.placeholderHrefs = links.slice(0, 3);

  // The hypothesis under test: the placeholder token is dead from the outside
  // (curl gets 404) but may resolve for the page itself, which carries the
  // session cookies. Fetch it in-page with credentials and report what happens.
  if (m) {
    const url = 'https://googleusercontent.com/' + m[0];
    report.placeholderUrl = url;
    try {
      const r = await fetch(url, { credentials: 'include' });
      const buf = await r.arrayBuffer();
      report.placeholderFetch = { status: r.status, type: r.headers.get('content-type'), bytes: buf.byteLength };
    } catch (e) {
      report.placeholderFetch = { error: String((e && e.message) || e) };
    }
  }

  // Sanity check on the other candidate source: the blob URL the <img> points at.
  if (imgs.length) {
    try {
      const r = await fetch(imgs[imgs.length - 1].src);
      const buf = await r.arrayBuffer();
      report.blobFetch = { status: r.status, type: r.headers.get('content-type'), bytes: buf.byteLength };
    } catch (e) {
      report.blobFetch = { error: String((e && e.message) || e) };
    }
  }
  return JSON.stringify(report);
})()`;

async function main() {
  const prompt = process.argv[2] || 'gere uma imagem simples de um triangulo azul';
  const timeoutArg = process.argv.indexOf('--timeout');
  const timeout = timeoutArg > 0 ? Number(process.argv[timeoutArg + 1]) : 90000;

  const list = await (await fetch(CDP + '/json/list')).json();
  const page = list.find((t) => t.type === 'page' && /gemini\.google\.com/.test(t.url));
  if (!page) throw new Error('no gemini page on ' + CDP);

  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.call('Network.enable');
  await cdp.call('Runtime.enable');

  // Read-only modes: observe the page without driving a turn.
  if (prompt === '--list-buttons') {
    console.log(
      await evaluate(
        cdp,
        'JSON.stringify([...document.querySelectorAll("button,[role=\\"button\\"]")]' +
          '.map((e) => ({ label: e.getAttribute("aria-label"), title: e.getAttribute("title"), cls: String(e.className).slice(0, 40), txt: (e.textContent || "").trim().slice(0, 24), disabled: e.disabled === true }))' +
          '.filter((e) => e.label || e.txt))'
      )
    );
    cdp.close();
    return;
  }
  if (prompt === '--composer') {
    // Diagnose the send path: insert text the same way the extension does, then
    // report what the page thinks the composer and its buttons look like.
    const text = process.argv[3] || 'teste de insercao';
    const out = await evaluate(
      cdp,
      `(async function () {
        const rt = document.querySelector('rich-textarea');
        const q = rt && rt.__quill;
        const state = { richTextarea: !!rt, quill: !!q };
        if (q && typeof q.setText === 'function') {
          q.setText('', 'user');
          q.insertText(q.getLength() - 1, ${JSON.stringify(text)}, 'user');
          state.modelText = q.getText();
        }
        await new Promise((r) => setTimeout(r, 1200));
        const ed = document.querySelector('div.ql-editor[contenteditable="true"]');
        state.editorVisible = !!ed && ed.offsetParent !== null;
        state.editorBox = ed ? JSON.stringify(ed.getBoundingClientRect()) : null;
        state.buttons = [...document.querySelectorAll('button,[role="button"]')]
          .map((e) => ({
            label: (e.getAttribute('aria-label') || e.getAttribute('title') || '').slice(0, 40),
            disabled: e.disabled === true || e.getAttribute('aria-disabled') === 'true',
            visible: e.offsetParent !== null,
            cls: String(e.className).slice(0, 30)
          }))
          .filter((e) => /enviar|send|stop|parar|interromper|mais|more/i.test(e.label));
        return JSON.stringify(state, null, 2);
      })()`
    );
    console.log(out);
    cdp.close();
    return;
  }
  if (prompt === '--observe-text') {
    // Observação passiva: grava todos os textos que o stream traz até o usuário
    // enviar Ctrl+C. Útil para ver o que o canal escreve num turno com anexo de
    // arquivo (o que chega no texto, como o caminho aparece, etc.).
    cdp.on(async (msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const r = msg.params.response;
      const url = r.url || '';
      if (url.indexOf('processSession') === -1) return;
      const rid = msg.params.requestId;
      try {
        const body = await cdp.call('Network.getResponseBody', { requestId: rid });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        const m = /image_generation_content/.test(text) ? ' [IMAGE_TOKEN]' : '';
        console.log(`FRAME ${rid}: ${text.length} bytes${m}`);
        console.log(text.slice(0, 500));
        console.log('---');
      } catch (e) {
        /* stream may still be open */
      }
    });
    console.log('observing stream text; send a message with a file attachment, then Ctrl+C');
    return;
  }
  if (prompt === '--fetch-status') {
    // fetch() in a page cannot reveal the status of a cross-origin reply without
    // CORS: it rejects as "Failed to fetch" for 404, for a missing CORS header and
    // for a CSP block alike. The network layer can tell them apart, so ask it.
    const url = process.argv[3];
    if (!url) throw new Error('--fetch-status needs a URL');
    const seen = [];
    cdp.on((msg) => {
      if (msg.method !== 'Network.responseReceived') return;
      const r = msg.params.response;
      if (seen.length < 20) seen.push({ status: r.status, url: r.url.slice(0, 90), mime: r.mimeType });
    });
    cdp.on((msg) => {
      if (msg.method === 'Network.loadingFailed') seen.push({ failed: msg.params.errorText, type: msg.params.type });
    });
    const inPage = await evaluate(
      cdp,
      `fetch(${JSON.stringify(url)}, { credentials: 'include' }).then((r) => 'resolved:' + r.status + ':' + r.headers.get('content-type')).catch((e) => 'rejected:' + e.message)`
    );
    await sleep(1500);
    console.log(JSON.stringify({ inPage, network: seen }, null, 2));
    cdp.close();
    return;
  }
  if (prompt === '--fetch') {
    const url = process.argv[3];
    if (!url) throw new Error('--fetch needs a URL');
    // Does the URL resolve for the page itself (session cookies), or is it a token
    // only the app can turn into pixels?
    const out = await evaluate(
      cdp,
      `(async function () {
        try {
          const r = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
          let len = 0;
          try { len = (await r.arrayBuffer()).byteLength; } catch (e) { len = -1; }
          return JSON.stringify({ url: ${JSON.stringify(url)}, status: r.status, type: r.headers.get('content-type'), bytes: len });
        } catch (e) {
          // A CSP connect-src that forbids blob:/the host shows up here too.
          return JSON.stringify({ url: ${JSON.stringify(url)}, error: String((e && e.message) || e) });
        }
      })()`
    );
    console.log(out);
    cdp.close();
    return;
  }

  const bodies = [];
  const streams = new Set();
  cdp.on(async (msg) => {
    if (msg.method === 'Network.responseReceived') {
      const url = msg.params.response.url || '';
      if (url.indexOf('processSession') !== -1) streams.add(msg.params.requestId);
    }
    if (msg.method === 'Network.loadingFinished' && streams.has(msg.params.requestId)) {
      try {
        const body = await cdp.call('Network.getResponseBody', { requestId: msg.params.requestId });
        bodies.push({ requestId: msg.params.requestId, body: body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body });
      } catch (e) {
        /* the stream may still be open; the page target often refuses mid-flight */
      }
    }
  });

  const before = await evaluate(cdp, INSPECT);
  console.log('before:', before);

  const promptJson = JSON.stringify(prompt);
  const drive = await evaluate(cdp, DRIVE.replace('%PROMPT%', promptJson).replace('%PROMPT_RAW%', promptJson));
  console.log('drive:', drive);
  if (drive !== 'CLICKED' && drive !== 'INSERT_MISMATCH: ' && drive.indexOf('CLICKED') !== 0) {
    console.log('note: drive did not report CLICKED');
  }

  const deadline = Date.now() + timeout;
  let report = null;
  // A conversation that already shows an image must not end the wait: only an image
  // whose blob URL is not in the "before" snapshot counts as this turn's answer.
  const beforeSrcs = JSON.parse(before).blobSrcs || [];
  // The timeline answers the question the capture code needs: how long after the
  // send does the image become readable? That constant is IMAGE_WAIT_MS.
  const sentAt = Date.now();
  const timeline = [];
  while (Date.now() < deadline) {
    await sleep(3000);
    report = JSON.parse(await evaluate(cdp, INSPECT));
    const fresh = (report.blobSrcs || []).filter((src) => beforeSrcs.indexOf(src) === -1);
    timeline.push({ ms: Date.now() - sentAt, blobImages: report.blobImages, fresh: fresh.length, bytes: (JSON.stringify(report).length) });
    if (fresh.length) break;
  }
  console.log('timeline:', JSON.stringify(timeline));

  const placeholder = bodies.filter((b) => b.body.indexOf('image_generation_content') !== -1);
  fs.writeFileSync(OUT, JSON.stringify({ prompt, bodies, placeholderBodies: placeholder.length }, null, 2));

  console.log('after:', JSON.stringify(report, null, 2));
  console.log('stream bodies caught:', bodies.length, '| with image_generation_content:', placeholder.length);
  console.log('raw bodies written to ' + OUT);
  cdp.close();
}

main().catch((e) => {
  console.error('probe failed:', e.message);
  process.exit(1);
});
