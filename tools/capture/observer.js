(() => {
  if (window.__cap && window.__cap.v === 1) return 'already-installed';
  const t0 = performance.now();
  const now = () => Math.round(performance.now() - t0);
  const cap = { v: 1, startedAt: new Date().toISOString(), reqs: [], errors: [] };
  window.__cap = cap;
  const INTEREST = /processSession|multi-watch|chooseServer|batchexecute|StreamGenerate/i;
  const MAX_CHUNK = 20000;
  const MAX_REQS = 300;
  let flushAt = 0;
  const flush = (force) => {
    const t = Date.now();
    if (!force && t - flushAt < 800) return;
    flushAt = t;
    try { sessionStorage.setItem('__cap', JSON.stringify(cap)); } catch (e) { /* quota */ }
  };
  const push = (rec) => {
    if (cap.reqs.length >= MAX_REQS) { cap.overflow = true; return; }
    cap.reqs.push(rec);
  };

  // ---- XHR (o app usa xhr para processSession / signaler)
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__c_url = String(u); this.__c_m = String(m);
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const url = this.__c_url || '';
    if (!INTEREST.test(url)) return XS.apply(this, arguments);
    const rec = {
      kind: 'xhr', url, method: this.__c_m,
      body: typeof body === 'string' ? body.slice(0, MAX_CHUNK) : (body ? '[' + (body.constructor && body.constructor.name) + ']' : null),
      tStart: now(), chunks: [], done: false, status: null,
    };
    push(rec); flush(true);
    const seen = { n: 0 };
    const onState = () => {
      try {
        if (this.readyState >= 3 && (this.responseType === '' || this.responseType === 'text')) {
          const txt = this.responseText;
          if (txt && txt.length > seen.n) {
            rec.chunks.push({ t: now(), d: txt.slice(seen.n, seen.n + MAX_CHUNK) });
            seen.n = txt.length;
            flush();
          }
        }
        if (this.readyState === 4) { rec.done = true; rec.status = this.status; rec.tEnd = now(); flush(true); }
      } catch (e) { cap.errors.push('xhr:' + String(e)); }
    };
    this.addEventListener('readystatechange', onState);
    this.addEventListener('loadend', onState);
    return XS.apply(this, arguments);
  };

  // ---- fetch (o app usa fetch para batchexecute)
  const F = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    const p = F.apply(this, arguments);
    if (!INTEREST.test(url)) return p;
    const rec = {
      kind: 'fetch', url,
      method: (init && init.method) || (input && input.method) || 'GET',
      body: init && typeof init.body === 'string' ? init.body.slice(0, MAX_CHUNK) : null,
      tStart: now(), chunks: [], done: false, status: null,
    };
    push(rec); flush(true);
    p.then((res) => {
      rec.status = res.status; rec.ct = res.headers.get('content-type') || '';
      let reader = null;
      try { reader = res.body && res.body.getReader ? res.body.getReader() : null; } catch (e) { rec.err = String(e); }
      if (!reader) {
        return res.clone().text().then((t) => { rec.chunks.push({ t: now(), d: t.slice(0, MAX_CHUNK) }); rec.done = true; rec.tEnd = now(); flush(true); });
      }
      const dec = new TextDecoder();
      const pump = () => reader.read().then(({ done, value }) => {
        if (value) { rec.chunks.push({ t: now(), d: dec.decode(value, { stream: true }).slice(0, MAX_CHUNK) }); flush(); }
        if (done) { rec.done = true; rec.tEnd = now(); flush(true); return; }
        return pump();
      }).catch((e) => { rec.err = String(e); flush(true); });
      return pump();
    }).catch((e) => { rec.err = String(e); flush(true); });
    return p;
  };

  setInterval(() => flush(true), 1000);
  return 'installed';
})()
