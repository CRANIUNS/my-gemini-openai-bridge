#!/usr/bin/env node
'use strict';
// Minimal CDP driver for the capture Chromium (127.0.0.1:9222).
// Usage:
//   node cdp.js list
//   node cdp.js new <url>
//   node cdp.js install <targetId>        # inject observer.js into the page (MAIN world) + focus tab
//   node cdp.js dom <targetId>            # survey composer / send button candidates
//   node cdp.js send <targetId> <text>    # type into the composer and submit (trusted Enter, then button click)
//   node cdp.js dump <targetId> <outfile> # read back window.__cap / sessionStorage.__cap
//   node cdp.js eval <targetId> <expr>    # generic Runtime.evaluate (returnByValue, awaitPromise)
const fs = require('fs');
const path = require('path');

const HTTP = process.env.CDP_HTTP || 'http://127.0.0.1:9222';
const OBSERVER = path.join(__dirname, 'observer.js');

async function listTargets() {
  const res = await fetch(HTTP + '/json/list');
  return res.json();
}

async function targetById(id) {
  const all = await listTargets();
  const hit = all.find((t) => t.id === id);
  if (!hit) throw new Error('target not found: ' + id);
  return hit;
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = (e) => reject(new Error('ws error: ' + (e.message || 'unknown')));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  };
  const send = (method, params = {}, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout: ' + method)); } }, timeoutMs);
    ws.send(JSON.stringify({ id, method, params }));
  });
  return { ws, send };
}

async function withTarget(id, fn) {
  const t = await targetById(id);
  const { ws, send } = await connect(t.webSocketDebuggerUrl);
  try { return await fn({ send, target: t }); } finally { ws.close(); }
}

const evaluate = async (send, expression, awaitPromise = true) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true });
  if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails).slice(0, 500));
  return r.result && r.result.value;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForComposer(send, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await evaluate(send, `(() => {
      const vis = el => el && el.offsetParent !== null && el.getBoundingClientRect().width > 50;
      return [...document.querySelectorAll('div[contenteditable="true"], textarea')].filter(vis).length > 0;
    })()`);
    if (ok) return true;
    await sleep(700);
  }
  return false;
}

async function cmdSend(send, text) {
  if (!(await waitForComposer(send))) return { ok: false, why: 'composer-timeout' };
  const before = await evaluate(send, `(window.__cap ? window.__cap.reqs.length : -1)`);
  const typed = await evaluate(send, `(() => {
    const txt = ${JSON.stringify(text)};
    const rt = document.querySelector('rich-textarea');
    const q = rt && rt.__quill;
    if (q && typeof q.setText === 'function') {
      try {
        q.setText('', 'user');
        q.insertText(q.getLength() - 1, txt, 'user');
        const mText = (q.getText() || '').trim();
        if (mText === txt.trim()) {
          return { ok: true, mode: 'quill', text: mText.slice(0, 200) };
        }
      } catch (e) { /* fall through to execCommand */ }
    }
    const vis = el => el && el.offsetParent !== null && el.getBoundingClientRect().width > 50;
    const cands = [...document.querySelectorAll('div[contenteditable="true"], textarea')].filter(vis);
    if (!cands.length) return { ok: false, why: 'no-composer' };
    const el = cands[0];
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    let ok = false;
    try { ok = document.execCommand('insertText', false, txt); } catch (e) { ok = 'execCommand-failed:' + e; }
    return { ok, mode: 'execCommand', tag: el.tagName, n: cands.length, text: (el.innerText || el.value || '').slice(0, 200) };
  })()`);
  await sleep(500);

  // Trusted Enter (isTrusted=true), then keyUp.
  const keyParams = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, code: 'Enter', key: 'Enter', text: '\r', unmodifiedText: '\r' };
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...keyParams });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', ...keyParams });

  let after = await evaluate(send, `(() => {
    const vis = el => el && el.offsetParent !== null && el.getBoundingClientRect().width > 50;
    const el = [...document.querySelectorAll('div[contenteditable="true"], textarea')].filter(vis)[0];
    return { text: el ? (el.innerText || el.value || '').slice(0, 120) : null, reqs: window.__cap ? window.__cap.reqs.length : -1 };
  })()`);

  let clicked = null;
  if (after.text && after.text.trim().length > 0) {
    // Fallback: click the visible send button with a trusted mouse event.
    const rect = await evaluate(send, `(() => {
      const vis = el => el && el.offsetParent !== null && el.getBoundingClientRect().width > 8;
      const btns = [...document.querySelectorAll('button')].filter(vis).filter(b => {
        const a = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.className || '');
        return /enviar|send|submit/i.test(a);
      });
      if (!btns.length) return null;
      const r = btns[btns.length - 1].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: btns[btns.length - 1].getAttribute('aria-label') };
    })()`);
    if (rect) {
      const base = { x: Math.round(rect.x), y: Math.round(rect.y), button: 'left', clickCount: 1 };
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base });
      clicked = rect.label;
      await sleep(1200);
      after = await evaluate(send, `(() => {
        const vis = el => el && el.offsetParent !== null && el.getBoundingClientRect().width > 50;
        const el = [...document.querySelectorAll('div[contenteditable="true"], textarea')].filter(vis)[0];
        return { text: el ? (el.innerText || el.value || '').slice(0, 120) : null, reqs: window.__cap ? window.__cap.reqs.length : -1 };
      })()`);
    }
  }
  const newReqs = await evaluate(send, `(() => {
    const c = window.__cap; if (!c) return [];
    return c.reqs.slice(${before < 0 ? 0 : before}).map(r => ({ kind: r.kind, method: r.method, url: r.url.slice(0, 110), body: (r.body || '').slice(0, 90) }));
  })()`);
  return { typed, clicked, after, newReqs };
}

async function main() {
  const [cmd, a1, a2] = process.argv.slice(2);
  if (cmd === 'list') {
    const all = await listTargets();
    console.log(all.filter((t) => t.type === 'page').map((t) => `${t.id} | ${t.url.slice(0, 100)}`).join('\n'));
    return;
  }
  if (cmd === 'new') {
    const res = await fetch(HTTP + '/json/new?' + encodeURIComponent(a1), { method: 'PUT' });
    const t = await res.json();
    console.log(JSON.stringify({ id: t.id, url: t.url }));
    return;
  }
  if (cmd === 'install') {
    const src = fs.readFileSync(OBSERVER, 'utf8');
    const out = await withTarget(a1, async ({ send }) => {
      await send('Page.bringToFront', {});
      const r = await evaluate(send, `(() => { try { ${src} } catch (e) { return 'error: ' + e; } })()`, false);
      return r;
    });
    console.log(JSON.stringify({ install: out }));
    return;
  }
  if (cmd === 'dom') {
    const out = await withTarget(a1, async ({ send }) => evaluate(send, `(() => {
      const vis = el => el && el.offsetParent !== null;
      const ed = [...document.querySelectorAll('div[contenteditable="true"], textarea')].filter(vis)
        .map(el => ({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 80), ph: el.getAttribute('data-placeholder') || el.getAttribute('aria-label') || '', w: Math.round(el.getBoundingClientRect().width) }));
      const btns = [...document.querySelectorAll('button')].filter(vis)
        .map(b => ({ label: b.getAttribute('aria-label') || b.getAttribute('title') || '', txt: (b.innerText || '').trim().slice(0, 20), cls: (b.className || '').toString().slice(0, 60) }))
        .filter(b => b.label || b.txt).slice(0, 40);
      return { url: location.href, title: document.title, editors: ed.slice(0, 10), buttons: btns };
    })()`));
    console.log(JSON.stringify(out, null, 1));
    return;
  }
  if (cmd === 'send') {
    const out = await withTarget(a1, async ({ send }) => cmdSend(send, a2));
    console.log(JSON.stringify(out, null, 1));
    return;
  }
  if (cmd === 'dump') {
    const json = await withTarget(a1, async ({ send }) => {
      const live = await evaluate(send, `(() => { try { return JSON.stringify(window.__cap || null); } catch (e) { return null; } })()`);
      const stored = await evaluate(send, `(() => { try { return sessionStorage.getItem('__cap'); } catch (e) { return null; } })()`);
      if (!live) return stored || null;
      if (!stored) return live;
      return live.length >= stored.length ? live : stored;
    });
    if (!json) { console.log('no capture data'); process.exit(2); }
    fs.writeFileSync(a2, json);
    const parsed = JSON.parse(json);
    console.log(JSON.stringify({ outfile: a2, bytes: json.length, reqs: parsed.reqs.length, errors: parsed.errors.slice(0, 5) }));
    return;
  }
  if (cmd === 'eval') {
    const out = await withTarget(a1, async ({ send }) => evaluate(send, a2));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1));
    return;
  }
  console.error('unknown command: ' + cmd);
  process.exit(1);
}

main().catch((e) => { console.error('FAIL: ' + e.message); process.exit(1); });
