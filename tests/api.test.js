/*
 * api.test.js — the HTTP surface against a scripted fake extension.
 *
 * The point is to test the contract without a browser: the channel here is what
 * native-host/host.js would be feeding from the extension, so every assertion is
 * about real wire behaviour (status codes, SSE framing, queue admission, abort).
 */
'use strict';

const test = require('node:test');
const { after: afterAll } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('../native-host/server.js');
const { encode, Decoder } = require('../native-host/native-messaging.js');

const MODEL = 'gemini-auto';

/** Apps created by boot(); see the safety net below. */
const liveApps = new Set();

/**
 * Safety net for the whole file. Registered at module top-level so node:test
 * always runs it after tests finish or fail: a test that fails before its own
 * close() leaves an open listener and an unawaited fetch, which would otherwise
 * keep the runner alive.
 */
afterAll(async () => {
  for (const entry of [...liveApps]) {
    entry.aborter.abort();
    await entry.server.close().catch(() => {});
  }
  liveApps.clear();
});

function fakeChannel() {
  const sent = [];
  const channel = {
    sent,
    send(msg) {
      sent.push(msg);
      if (channel.onSend) channel.onSend(msg);
    }
  };
  return channel;
}

async function boot(options, t) {
  const server = createServer(Object.assign({ port: 0, log: () => {} }, options || {}));
  const channel = fakeChannel();
  server.attach(channel);
  const info = await server.listen();
  const aborter = new AbortController();
  const entry = { server, aborter };
  liveApps.add(entry);
  // A test may also ask for its own cleanup hook; both paths end in the same close().
  if (t && typeof t.after === 'function') t.after(() => server.close());
  return {
    server,
    channel,
    port: info.port,
    url: info.url,
    async close() {
      liveApps.delete(entry);
      aborter.abort();
      await server.close();
    },
    post(pathname, body) {
      return fetch(info.url + pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Aborted when the test ends: an unawaited request must not keep the run alive.
        signal: aborter.signal,
        body: typeof body === 'string' ? body : JSON.stringify(body)
      });
    },
    chat(body) {
      return this.post('/v1/chat/completions', body);
    },
    async waitForSent(n, timeoutMs = 1000) {
      const deadline = Date.now() + timeoutMs;
      while (channel.sent.length < n) {
        if (Date.now() > deadline) throw new Error('timed out waiting for ' + n + ' channel messages, got ' + channel.sent.length);
        await new Promise((r) => setTimeout(r, 5));
      }
      return channel.sent;
    }
  };
}

function chatBody(overrides) {
  return Object.assign(
    { model: MODEL, messages: [{ role: 'user', content: 'diga apenas ok' }] },
    overrides || {}
  );
}

/* ---------------------------------------------------------------------- models */

test('/v1/models lists the bridge model in OpenAI shape', async () => {
  const app = await boot();
  const res = await fetch(app.url + '/v1/models');
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.object, 'list');
  assert.strictEqual(body.data.length, 1);
  assert.strictEqual(body.data[0].id, MODEL);
  assert.strictEqual(body.data[0].object, 'model');
  assert.ok(body.data[0].created > 0);
  await app.close();
});

test('/v1/models rejects non-GET', async () => {
  const app = await boot();
  const res = await app.post('/v1/models', {});
  assert.strictEqual(res.status, 405);
  assert.strictEqual(res.headers.get('allow'), 'GET');
  await app.close();
});

test('unknown paths return an OpenAI-shaped 404', async () => {
  const app = await boot();
  const res = await fetch(app.url + '/v1/embeddings');
  assert.strictEqual(res.status, 404);
  const body = await res.json();
  assert.strictEqual(body.error.code, 'not_found');
  assert.strictEqual(body.error.type, 'invalid_request_error');
  await app.close();
});

/* ------------------------------------------------------------------ chat: sync */

test('non-streaming completion injects system once per conversation and ignores prior user/assistant turns', async () => {
  const app = await boot();
  const pending = app.chat(
    chatBody({
      messages: [
        { role: 'system', content: 'responda curto' },
        { role: 'user', content: 'primeira pergunta' },
        { role: 'assistant', content: 'primeira resposta' },
        { role: 'user', content: 'segunda pergunta' }
      ]
    })
  );

  const [generate] = await app.waitForSent(1);
  assert.strictEqual(generate.type, 'generate');
  assert.ok(generate.prompt.includes('SYSTEM INSTRUCTIONS:\nresponda curto'));
  assert.ok(generate.prompt.includes('USER:\nsegunda pergunta'));
  assert.ok(!generate.prompt.includes('primeira pergunta'));
  assert.ok(!generate.prompt.includes('primeira resposta'));

  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'o' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'k' });
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok', conversationId: 'c_1', responseId: 'r_1' });

  const res = await pending;
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.object, 'chat.completion');
  assert.strictEqual(body.model, MODEL);
  assert.strictEqual(body.choices[0].message.role, 'assistant');
  assert.strictEqual(body.choices[0].message.content, 'ok');
  assert.strictEqual(body.choices[0].finish_reason, 'stop');
  assert.match(body.id, /^chatcmpl-[0-9a-f]{24}$/);
  assert.ok(body.usage.total_tokens >= 2);
  assert.strictEqual(body.x_bridge.conversationId, 'c_1');

  // 2o turno na mesma conversa com mesmo system: nao reenvia SYSTEM INSTRUCTIONS
  app.server.deliver({ type: 'ready', loggedIn: true, url: 'https://gemini.google.com/app/1' });
  const pending2 = app.chat(
    chatBody({
      messages: [
        { role: 'system', content: 'responda curto' },
        { role: 'user', content: 'terceira pergunta' }
      ]
    })
  );
  const [, gen2] = await app.waitForSent(2);
  assert.strictEqual(gen2.prompt, 'terceira pergunta');
  app.server.deliver({ type: 'done', requestId: gen2.requestId, text: 'ok2', conversationId: 'c_1' });
  assert.strictEqual((await pending2).status, 200);
  await app.close();
});

test('a text-parts content array is accepted and joined', async () => {
  const app = await boot();
  const pending = app.chat(
    chatBody({ messages: [{ role: 'user', content: [{ type: 'text', text: 'parte um' }, { type: 'text', text: 'parte dois' }] }] })
  );
  const [generate] = await app.waitForSent(1);
  assert.strictEqual(generate.prompt, 'parte um\nparte dois');
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });
  assert.strictEqual((await pending).status, 200);
  await app.close();
});

test('an empty turn fails loudly instead of returning an empty string', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);
  app.server.deliver({
    type: 'error',
    requestId: generate.requestId,
    code: 'EMPTY_RESPONSE',
    message: 'Gemini produced an empty turn'
  });
  const res = await pending;
  assert.strictEqual(res.status, 502);
  const body = await res.json();
  assert.strictEqual(body.error.code, 'empty_response');
  assert.strictEqual(body.error.type, 'api_error');
  await app.close();
});

/* ------------------------------------------------------------------- chat: SSE */

test('streaming completion emits role, deltas, finish_reason and [DONE]', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true }));
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/event-stream/);

  const [generate] = await app.waitForSent(1);
  const collect = res.text();
  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'o' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'k' });
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });

  const raw = await collect;
  const events = raw
    .split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice(6));

  assert.strictEqual(events[events.length - 1], '[DONE]');
  const payloads = events.slice(0, -1).map((e) => JSON.parse(e));
  assert.strictEqual(payloads[0].choices[0].delta.role, 'assistant');
  assert.strictEqual(payloads[0].choices[0].delta.content, '');
  assert.deepStrictEqual(
    payloads.map((p) => p.choices[0].delta.content).filter((c) => c),
    ['o', 'k']
  );
  const last = payloads[payloads.length - 1];
  assert.strictEqual(last.choices[0].finish_reason, 'stop');
  assert.deepStrictEqual(last.choices[0].delta, {});
  for (const p of payloads) {
    assert.strictEqual(p.object, 'chat.completion.chunk');
    assert.strictEqual(p.id, payloads[0].id);
  }
  await app.close();
});

test('a failure mid-stream is reported in-band, then the stream closes', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();
  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'parcial' });
  app.server.deliver({ type: 'error', requestId: generate.requestId, code: 'EMPTY_RESPONSE', message: 'turno vazio' });

  const raw = await collect;
  assert.match(raw, /"content":"parcial"/);
  assert.match(raw, /data: \{"error":\{"message":"turno vazio","type":"api_error","code":"empty_response","param":null\}\}/);
  assert.match(raw, /data: \[DONE\]\n\n$/);
  await app.close();
});

test('SSE still terminates cleanly when the turn never produced text', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: '' });
  const raw = await collect;
  assert.match(raw, /"code":"empty_response"/);
  assert.match(raw, /\[DONE\]/);
  await app.close();
});

/* ---------------------------------------------------------------- validation */

test('bad requests are rejected with 400 before touching the extension', async () => {
  const app = await boot();
  const cases = [
    ['not json', 'invalid_json'],
    ['[]', 'invalid_request'],
    [JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }), 'invalid_request'],
    [JSON.stringify({ model: MODEL, messages: [] }), 'invalid_request'],
    [JSON.stringify({ model: MODEL, messages: [{ role: 'assistant', content: 'x' }] }), 'invalid_request'],
    [JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: '' }] }), 'invalid_request']
  ];
  for (const [body, code] of cases) {
    const res = await app.chat(body);
    assert.strictEqual(res.status, 400, 'body: ' + body);
    assert.strictEqual((await res.json()).error.code, code, 'body: ' + body);
  }
  assert.strictEqual(app.channel.sent.length, 0, 'no turn may be driven for an invalid request');
  await app.close();
});

test('an unknown model is a 404 model_not_found, not a silent substitution', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ model: 'gemini-4-gluon' }));
  assert.strictEqual(res.status, 404);
  const body = await res.json();
  assert.strictEqual(body.error.code, 'model_not_found');
  assert.strictEqual(body.error.param, 'model');
  assert.strictEqual(app.channel.sent.length, 0);
  await app.close();
});

test('oversized bodies are rejected with 413', async () => {
  const app = await boot({ bodyLimit: 512 });
  const res = await app.chat(chatBody({ messages: [{ role: 'user', content: 'x'.repeat(2000) }] }));
  assert.strictEqual(res.status, 413);
  await app.close();
});

/* ------------------------------------------------------------ availability */

test('without an extension connection the bridge answers 503, stream or not', async () => {
  const app = await boot();
  app.server.detach();
  for (const stream of [false, true]) {
    const res = await app.chat(chatBody({ stream }));
    assert.strictEqual(res.status, 503, 'stream=' + stream);
    assert.strictEqual((await res.json()).error.code, 'bridge_unavailable');
  }
  await app.close();
});

test('the queue admits one turn at a time and answers 429 when the backlog is full', async () => {
  const app = await boot({ queueLimit: 1 });

  const first = app.chat(chatBody());
  await app.waitForSent(1);
  const second = app.chat(chatBody());
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(app.channel.sent.length, 1, 'the second turn must wait: one stream at a time in the tab');

  const third = await app.chat(chatBody());
  assert.strictEqual(third.status, 429);
  assert.strictEqual((await third.json()).error.code, 'queue_full');
  assert.strictEqual(third.headers.get('retry-after'), '1');

  // Finishing the first frees the slot and promotes the queued turn.
  const [generate] = app.channel.sent;
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'um' });
  assert.strictEqual((await first).status, 200);

  const sent = await app.waitForSent(2);
  assert.strictEqual(sent.length, 2);
  app.server.deliver({ type: 'done', requestId: sent[1].requestId, text: 'dois' });
  assert.strictEqual((await second).status, 200);
  await app.close();
});

test('a turn that never completes hits the upstream timeout', async () => {
  const app = await boot({ requestTimeoutMs: 120 });
  const res = await app.chat(chatBody());
  assert.strictEqual(res.status, 504);
  assert.strictEqual((await res.json()).error.code, 'upstream_timeout');
  await app.close();
});

test('traffic from a request that is not in flight is ignored', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);
  app.server.deliver({ type: 'delta', requestId: 'req_foreign', text: 'injected' });
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });
  const body = await (await pending).json();
  assert.strictEqual(body.choices[0].message.content, 'ok');
  await app.close();
});

/* -------------------------------------------------------------------- guards */

test('non-loopback Host and browser origins are refused (DNS rebinding / page fetch)', async () => {
  const app = await boot();

  const hostRes = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: app.port, path: '/v1/models', method: 'GET', headers: { Host: 'evil.example.com' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.strictEqual(hostRes.status, 403);
  assert.strictEqual(JSON.parse(hostRes.body).error.code, 'host_not_allowed');

  const originRes = await fetch(app.url + '/v1/models', { headers: { Origin: 'https://evil.example.com' } });
  assert.strictEqual(originRes.status, 403);
  assert.strictEqual((await originRes.json()).error.code, 'origin_not_allowed');

  const extOrigin = await fetch(app.url + '/v1/models', { headers: { Origin: 'chrome-extension://abcdefghijklmnop/' } });
  assert.strictEqual(extOrigin.status, 200);
  await app.close();
});

/* --------------------------------------------------------------------- abort */

test('a client that walks away aborts the turn in the tab', async () => {
  const app = await boot();
  const request = {
    host: '127.0.0.1',
    port: app.port,
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  };
  const req = http.request(request, (res) => {
    res.once('data', () => req.destroy());
  });
  req.end(JSON.stringify(chatBody({ stream: true })));

  await app.waitForSent(1, 2000);
  const generate = app.channel.sent[0];
  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'parc' });

  await app.waitForSent(2, 2000);
  const abort = app.channel.sent.find((m) => m.type === 'abort');
  assert.ok(abort, 'the tab must be told to stop the turn: ' + JSON.stringify(app.channel.sent));
  assert.strictEqual(abort.requestId, generate.requestId);
  await app.close();
});

/* -------------------------------------------------------------------- health */

test('/health reports connection and queue state', async () => {
  const app = await boot();
  // The extension announces the link as soon as it connects, with no tab involved:
  // "connected" must not depend on a Gemini tab being open. The host acknowledges
  // it, because the extension keeps retrying the handshake until it sees the ack.
  app.server.deliver({ type: 'hello', version: '0.1.0' });
  let res = await fetch(app.url + '/health');
  let body = await res.json();
  assert.strictEqual(body.extension.connected, true);
  assert.strictEqual(body.extension.loggedIn, false);
  assert.strictEqual(body.extension.extensionVersion, '0.1.0');
  const welcome = app.channel.sent.filter((m) => m.type === 'welcome');
  assert.strictEqual(welcome.length, 1, 'hello must be acknowledged');
  assert.strictEqual(welcome[0].hostVersion, '0.0.0');

  app.server.deliver({ type: 'ready', loggedIn: true, url: 'https://gemini.google.com/app' });
  res = await fetch(app.url + '/health');
  body = await res.json();
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.extension.connected, true);
  assert.strictEqual(body.extension.loggedIn, true);
  assert.strictEqual(body.inflight, null);

  const pending = app.chat(chatBody());
  await app.waitForSent(2);
  body = await (await fetch(app.url + '/health')).json();
  assert.match(body.inflight, /^req_[0-9a-f]{16}$/);

  const generate = app.channel.sent.find((m) => m.type === 'generate');
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });
  await pending;
  await app.close();
});

test('detaching mid-turn fails the in-flight request and clears the queue', async () => {
  const app = await boot({ queueLimit: 2 });
  const first = app.chat(chatBody());
  await app.waitForSent(1);
  const second = app.chat(chatBody());
  await new Promise((r) => setTimeout(r, 20));

  app.server.detach();
  assert.strictEqual((await first).status, 503);
  assert.strictEqual((await second).status, 503);
  const health = await (await fetch(app.url + '/health')).json();
  assert.strictEqual(health.queued, 0);
  await app.close();
});

/* --------------------------------------------------------- native messaging */

test('the native messaging decoder handles split and batched reads', () => {
  const decoder = new Decoder();
  const one = encode({ type: 'delta', requestId: 'r1', text: 'ok' });
  const two = encode({ type: 'done', requestId: 'r1', text: 'ok' });

  // split in the middle of the length prefix and again inside the payload
  assert.deepStrictEqual(decoder.push(one.subarray(0, 2)), []);
  assert.deepStrictEqual(decoder.push(one.subarray(2, 7)), []);
  const rest = decoder.push(one.subarray(7));
  assert.strictEqual(rest.length, 1);
  assert.strictEqual(rest[0].text, 'ok');

  // two messages arriving in one chunk
  const both = decoder.push(Buffer.concat([two, encode({ type: 'ping' })]));
  assert.deepStrictEqual(
    both.map((m) => m.type),
    ['done', 'ping']
  );

  const big = encode({ type: 'done', text: 'x'.repeat(70000) });
  assert.strictEqual(decoder.push(big)[0].text.length, 70000);
  assert.throws(() => decoder.push(Buffer.from([0xff, 0xff, 0xff, 0x7f])), /implausible native message length/);
});

/* -------------------------------------------------------------------- images */

// The token Gemini writes where the picture should be. Dead from the outside (curl
// gets 404): the page turns it into pixels, and it is the page that hands us bytes.
const TOKEN = 'http://googleusercontent.com/image_generation_content/16_1151';
const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d4948445200000001', 'hex');

function imagePayload(bytes) {
  return { mime: 'image/png', base64: (bytes || PNG_BYTES).toString('base64') };
}

async function bootWithImages(options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gb-images-'));
  const app = await boot(Object.assign({ imageDir: dir }, options || {}));
  app.imageDir = dir;
  app.cleanup = async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return app;
}

function ssePayloads(raw) {
  return raw
    .split('\n\n')
    .filter((block) => block.startsWith('data: ') && block.slice(6) !== '[DONE]')
    .map((block) => JSON.parse(block.slice(6)));
}

test('imagem: o token morto vira uma URL nossa, e essa URL entrega os bytes', async () => {
  const app = await bootWithImages();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({
    type: 'done',
    requestId: generate.requestId,
    text: 'Desenho:\n<' + TOKEN + '>',
    image: imagePayload()
  });

  const res = await pending;
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  const url = body.x_bridge.image.url;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/v1\/images\/[a-f0-9]{16}\.png$/);
  assert.strictEqual(body.x_bridge.image.mime, 'image/png');
  assert.strictEqual(body.x_bridge.image.bytes, PNG_BYTES.length);
  assert.strictEqual(body.choices[0].message.content, 'Desenho:\n![imagem gerada](' + url + ')');
  assert.ok(body.choices[0].message.content.indexOf('image_generation_content') === -1, 'o token morto nao pode sobrar');

  const img = await fetch(url);
  assert.strictEqual(img.status, 200);
  assert.strictEqual(img.headers.get('content-type'), 'image/png');
  assert.deepStrictEqual(Buffer.from(await img.arrayBuffer()), PNG_BYTES);

  // O mesmo turno duas vezes nao duplica arquivo: o nome e' o hash do conteudo.
  assert.strictEqual(fs.readdirSync(app.imageDir).length, 1);
  await app.cleanup();
});

test('imagem: payload grande demais e ignorado e o token morto e removido', async () => {
  const app = await bootWithImages({ maxImageBytes: 8 });
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({
    type: 'done',
    requestId: generate.requestId,
    text: 'veja <' + TOKEN + '> e pronto',
    image: imagePayload()
  });

  const body = await (await pending).json();
  assert.strictEqual(body.x_bridge.image, null);
  // Sem imagem para servir, um link que 404 daria ao cliente um link quebrado.
  assert.strictEqual(body.choices[0].message.content, 'veja  e pronto');
  assert.strictEqual(fs.readdirSync(app.imageDir).length, 0);
  await app.cleanup();
});

test('imagem: nome fora do padrao nao escapa do diretorio', async () => {
  const app = await bootWithImages();
  for (const name of ['..%2F..%2Fserver.js', 'nope.png', 'ABCDEF0123456789.png', 'a'.repeat(16) + '.gif']) {
    const res = await fetch(app.url + '/v1/images/' + name);
    assert.strictEqual(res.status, 404, name + ' deveria dar 404');
    assert.strictEqual((await res.json()).error.code, 'not_found');
  }
  const post = await app.post('/v1/images/abc.png', {});
  assert.strictEqual(post.status, 405);
  await app.cleanup();
});

test('imagem + streaming: o token e retido nos deltas e a imagem chega no fim', async () => {
  const app = await bootWithImages();
  const res = await app.chat(chatBody({ stream: true }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();

  app.server.deliver({ type: 'started', requestId: generate.requestId });
  // Token partido entre deltas, como no stream real: nenhum pedaco pode vazar.
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'Desenho: <' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: TOKEN });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: '>' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: ' fim' });
  app.server.deliver({
    type: 'done',
    requestId: generate.requestId,
    text: 'Desenho: <' + TOKEN + '> fim',
    image: imagePayload()
  });

  const raw = await collect;
  assert.ok(raw.indexOf('image_generation_content') === -1, 'o token morto nao pode aparecer no SSE');
  const payloads = ssePayloads(raw);
  const content = payloads.map((p) => p.choices[0].delta.content).join('');
  const url = /!\[imagem gerada\]\((http:\/\/127\.0\.0\.1:\d+\/v1\/images\/[a-f0-9]{16}\.png)\)/.exec(content);
  assert.ok(url, 'o streaming deve terminar com a imagem: ' + content);
  assert.strictEqual(content, 'Desenho:  fim\n\n![imagem gerada](' + url[1] + ')');
  assert.strictEqual(payloads[payloads.length - 1].choices[0].finish_reason, 'stop');
  const img = await fetch(url[1]);
  assert.strictEqual(img.status, 200);
  await app.cleanup();
});

test('imagem: turno que so tem o token, sem imagem capturada, falha em vez de vazio', async () => {
  const app = await bootWithImages();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({ type: 'done', requestId: generate.requestId, text: '<' + TOKEN + '>' });

  const res = await pending;
  assert.strictEqual(res.status, 502);
  assert.strictEqual((await res.json()).error.code, 'empty_response');
  await app.cleanup();
});

/* --------------------------------------------------- descartes visíveis e atribuição */

// "O cliente não recebeu a mensagem" precisa ter número em algum lugar. Um descarte
// silencioso é indistinguível de um bug do cliente, então estes testes travam o contrato:
// todo tráfego recusado é contado e aparece em /health.
test('turno com requestId desconhecido e contado e nao mexe no turno em curso', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);
  // O hello vem DEPOIS do generate: ele empurra um `welcome` para a fila do canal, e um
  // waitForSent(1) chamado antes disso devolveria o welcome no lugar do turno.
  app.server.deliver({ type: 'hello', version: '0.2.0' });

  app.server.deliver({ type: 'done', requestId: 'req_de_outro_cliente', text: 'resposta alheia' });
  assert.strictEqual(app.server.state.stats.droppedUnknownRequest, 1);
  assert.strictEqual(app.server.state.inflight.id, generate.requestId, 'o turno em curso fica intacto');

  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'certo' });
  const body = await (await pending).json();
  assert.strictEqual(body.choices[0].message.content, 'certo');

  const health = await (await fetch(app.url + '/health')).json();
  assert.strictEqual(health.drops.droppedUnknownRequest, 1);
  assert.strictEqual(health.extension.connected, true);
  await app.close();
});

test('contadores da extensao chegam em /health pelo hello/ping', async () => {
  const app = await boot();
  app.server.deliver({
    type: 'hello',
    version: '9.9.9',
    stats: { droppedNoEntry: 3, unsolicitedTurns: 2, droppedForeignTab: 0, droppedBadShape: 1, at: 1234 }
  });

  const health = await (await fetch(app.url + '/health')).json();
  assert.strictEqual(health.extension.extensionVersion, '9.9.9');
  assert.strictEqual(health.drops.extension.droppedNoEntry, 3);
  assert.strictEqual(health.drops.extension.unsolicitedTurns, 2);
  assert.strictEqual(health.drops.extension.at, 1234);
  await app.close();
});

test('timeout do host avisa a aba para parar (o proximo turno nao pode herdar um turno preso)', async () => {
  const app = await boot({ requestTimeoutMs: 40 });
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  const res = await pending;
  assert.strictEqual(res.status, 504);
  assert.strictEqual((await res.json()).error.code, 'upstream_timeout');

  const abort = app.channel.sent.find((m) => m.type === 'abort');
  assert.ok(abort, 'a aba tem de ser avisada: ' + JSON.stringify(app.channel.sent));
  assert.strictEqual(abort.requestId, generate.requestId);
  assert.strictEqual(app.server.state.stats.timedOutTurns, 1);
  await app.close();
});

test('FOREIGN_TURN do extension vira 409 tab_conflict (a resposta alheia nao e entregue)', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({
    type: 'error',
    requestId: generate.requestId,
    code: 'FOREIGN_TURN',
    message: 'outra mensagem foi enviada nesta aba durante o pedido'
  });

  const res = await pending;
  assert.strictEqual(res.status, 409);
  const body = await res.json();
  assert.strictEqual(body.error.code, 'tab_conflict');
  await app.close();
});

test('atribuicao fraca (late) viaja no x_bridge em vez de ficar invisivel', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'resposta', attribution: 'late' });
  const body = await (await pending).json();
  assert.strictEqual(body.choices[0].message.content, 'resposta');
  assert.strictEqual(body.x_bridge.attribution, 'late');
  await app.close();
});

test('turno normal sai marcado como wire', async () => {
  const app = await boot();
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });
  const body = await (await pending).json();
  assert.strictEqual(body.x_bridge.attribution, 'wire');
  await app.close();
});

test('turno que cresce alem do limite e cortado com response_too_large', async () => {
  const app = await boot({ maxTurnBytes: 64 });
  const pending = app.chat(chatBody());
  const [generate] = await app.waitForSent(1);

  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'x'.repeat(100) });

  const res = await pending;
  assert.strictEqual(res.status, 502);
  assert.strictEqual((await res.json()).error.code, 'response_too_large');
  await app.close();
});

/* ------------------------------------------------------------------ guardas de rede */

function httpPostRaw(url, body, headers) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('Content-Type errado no POST e recusado com 415 e nao chega a virar turno', async () => {
  const app = await boot();
  const res = await fetch(app.url + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: JSON.stringify(chatBody())
  });
  assert.strictEqual(res.status, 415);
  assert.strictEqual((await res.json()).error.code, 'unsupported_media_type');
  assert.strictEqual(app.channel.sent.length, 0, 'nenhum turno pode ser dirigido');
  await app.close();
});

test('POST sem Content-Type continua aceito (cliente minimo nao quebra)', async () => {
  const app = await boot();
  const pending = httpPostRaw(app.url + '/v1/chat/completions', JSON.stringify(chatBody()), {
    'Content-Length': Buffer.byteLength(JSON.stringify(chatBody()))
  });
  const [generate] = await app.waitForSent(1);
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ok' });
  const res = await pending;
  assert.strictEqual(res.status, 200);
  await app.close();
});

test('Host header fora do loopback e recusado (anti DNS rebinding)', async () => {
  const app = await boot();
  const res = await httpPostRaw(
    app.url + '/v1/chat/completions',
    JSON.stringify(chatBody()),
    { Host: 'casa-do-atacante.example', 'Content-Type': 'application/json' }
  );
  assert.strictEqual(res.status, 403);
  assert.strictEqual(JSON.parse(res.body).error.code, 'host_not_allowed');
  await app.close();
});

test('com token configurado, /v1 exige Authorization Bearer', async () => {
  const app = await boot({ authToken: 'segredo-de-teste' });

  const noAuth = await fetch(app.url + '/v1/models');
  assert.strictEqual(noAuth.status, 401);
  assert.strictEqual((await noAuth.json()).error.code, 'invalid_api_key');

  const wrong = await fetch(app.url + '/v1/models', { headers: { Authorization: 'Bearer outro' } });
  assert.strictEqual(wrong.status, 401);

  const ok = await fetch(app.url + '/v1/models', { headers: { Authorization: 'Bearer segredo-de-teste' } });
  assert.strictEqual(ok.status, 200);

  // /health fica aberto: é diagnóstico local, e não devolve nada de sensível.
  const health = await fetch(app.url + '/health');
  assert.strictEqual(health.status, 200);
  assert.strictEqual((await health.json()).authRequired, true);

  // A imagem é buscada por uma tag <img>, que não manda header: o token vai na query.
  const name = 'a'.repeat(16) + '.png';
  assert.strictEqual((await fetch(app.url + '/v1/images/' + name)).status, 401);
  assert.strictEqual(
    (await fetch(app.url + '/v1/images/' + name + '?token=segredo-de-teste')).status,
    404,
    'token na query passa do guard e chega no 404 do arquivo inexistente'
  );
  // Fora de /v1/images/*, ?token= nao e aceito: apenas Authorization Bearer.
  assert.strictEqual((await fetch(app.url + '/v1/models?token=segredo-de-teste')).status, 401);
  await app.close();
});

/* ----------------------------------------------------- late SSE, tools & prompt limit */

const SAMPLE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Read weather for a city',
      parameters: {
        type: 'object',
        required: ['city'],
        properties: { city: { type: 'string' } },
        additionalProperties: false
      }
    }
  }
];

test('SSE com attribution late (sem delta previo) entrega outcome.text', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();

  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'resposta tardia', attribution: 'late' });

  const raw = await collect;
  const payloads = ssePayloads(raw);
  const content = payloads.map((p) => p.choices[0].delta.content || '').join('');
  assert.strictEqual(content, 'resposta tardia');
  assert.strictEqual(payloads[payloads.length - 1].choices[0].finish_reason, 'stop');
  assert.match(raw, /data: \[DONE\]\n\n$/);
  await app.close();
});

test('tool calling sync valido retorna finish_reason tool_calls e content null', async () => {
  const app = await boot();
  const pending = app.chat(chatBody({ tools: SAMPLE_TOOLS }));
  const [generate] = await app.waitForSent(1);
  assert.ok(generate.prompt.includes('get_weather'));

  app.server.deliver({
    type: 'done',
    requestId: generate.requestId,
    text: '<tool_call>{"name":"get_weather","arguments":{"city":"SP"}}</tool_call>'
  });

  const res = await pending;
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.choices[0].finish_reason, 'tool_calls');
  assert.strictEqual(body.choices[0].message.content, null);
  assert.strictEqual(body.choices[0].message.tool_calls[0].type, 'function');
  assert.strictEqual(body.choices[0].message.tool_calls[0].function.name, 'get_weather');
  assert.deepStrictEqual(JSON.parse(body.choices[0].message.tool_calls[0].function.arguments), { city: 'SP' });
  await app.close();
});

test('tool calling SSE valido inclui type function e finish_reason tool_calls', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true, tools: SAMPLE_TOOLS }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();

  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: '<tool_call>{"name":"get_weather",' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: '"arguments":{"city":"RJ"}}</tool_call>' });
  app.server.deliver({
    type: 'done',
    requestId: generate.requestId,
    text: '<tool_call>{"name":"get_weather","arguments":{"city":"RJ"}}</tool_call>'
  });

  const raw = await collect;
  const payloads = ssePayloads(raw);
  const callChunk = payloads.find((p) => Array.isArray(p.choices[0].delta.tool_calls));
  assert.ok(callChunk, 'deve emitir chunk tool_calls');
  assert.strictEqual(callChunk.choices[0].delta.tool_calls[0].type, 'function');
  assert.strictEqual(callChunk.choices[0].delta.tool_calls[0].function.name, 'get_weather');
  assert.deepStrictEqual(JSON.parse(callChunk.choices[0].delta.tool_calls[0].function.arguments), { city: 'RJ' });
  assert.strictEqual(payloads[payloads.length - 1].choices[0].finish_reason, 'tool_calls');
  assert.match(raw, /data: \[DONE\]\n\n$/);
  await app.close();
});

test('tool calling invalido retorna 502 invalid_tool_call em sync e erro in-band em SSE sem travar', async () => {
  const app = await boot();
  const syncPending = app.chat(chatBody({ tools: SAMPLE_TOOLS }));
  const [gen1] = await app.waitForSent(1);
  app.server.deliver({ type: 'done', requestId: gen1.requestId, text: '<tool_call>{bad}</tool_call>' });
  const syncRes = await syncPending;
  assert.strictEqual(syncRes.status, 502);
  assert.strictEqual((await syncRes.json()).error.code, 'invalid_tool_call');

  const sseRes = await app.chat(chatBody({ stream: true, tools: SAMPLE_TOOLS }));
  const [, gen2] = await app.waitForSent(2);
  const collect = sseRes.text();
  app.server.deliver({ type: 'started', requestId: gen2.requestId });
  app.server.deliver({ type: 'delta', requestId: gen2.requestId, text: '<tool_call>{bad}</tool_call>' });
  app.server.deliver({ type: 'done', requestId: gen2.requestId, text: '<tool_call>{bad}</tool_call>' });
  const raw = await collect;
  assert.match(raw, /"code":"invalid_tool_call"/);
  assert.match(raw, /data: \[DONE\]\n\n$/);
  await app.close();
});

test('tool calling SSE com resposta em texto normal nao duplica conteudo', async () => {
  const app = await boot();
  const res = await app.chat(chatBody({ stream: true, tools: SAMPLE_TOOLS }));
  const [generate] = await app.waitForSent(1);
  const collect = res.text();

  app.server.deliver({ type: 'started', requestId: generate.requestId });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'ola ' });
  app.server.deliver({ type: 'delta', requestId: generate.requestId, text: 'mundo' });
  app.server.deliver({ type: 'done', requestId: generate.requestId, text: 'ola mundo' });

  const raw = await collect;
  const payloads = ssePayloads(raw);
  const content = payloads.map((p) => p.choices[0].delta.content || '').join('');
  assert.strictEqual(content, 'ola mundo');
  assert.strictEqual(payloads[payloads.length - 1].choices[0].finish_reason, 'stop');
  await app.close();
});

test('prompt acima de maxPromptChars e rejeitado com 400 antes de tocar na extensao', async () => {
  const app = await boot({ maxPromptChars: 20 });
  const res = await app.chat(chatBody({ messages: [{ role: 'user', content: 'x'.repeat(30) }] }));
  assert.strictEqual(res.status, 400);
  const body = await res.json();
  assert.strictEqual(body.error.code, 'invalid_request');
  assert.strictEqual(app.channel.sent.length, 0);
  await app.close();
});

test('tool calling deduplica schemas na mesma conversa e reenvia ao trocar de conversa', async () => {
  const app = await boot();

  // Turno 1: envia schema completo e fixa conversa c_dedup1
  const p1 = app.chat(chatBody({ tools: SAMPLE_TOOLS }));
  const [g1] = await app.waitForSent(1);
  assert.ok(g1.prompt.includes('AVAILABLE TOOLS (JSON Schema):'));
  app.server.deliver({
    type: 'done',
    requestId: g1.requestId,
    text: '<tool_call>{"name":"get_weather","arguments":{"city":"SP"}}</tool_call>',
    conversationId: 'c_dedup1'
  });
  assert.strictEqual((await p1).status, 200);

  // Turno 2 (round-trip role: tool na mesma conversa): usa protocolo compacto
  app.server.deliver({ type: 'ready', loggedIn: true, url: 'https://gemini.google.com/app/dedup1' });
  const p2 = app.chat(
    chatBody({
      tools: SAMPLE_TOOLS,
      messages: [
        { role: 'user', content: 'tempo em SP?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SP"}' } }]
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp":22}' }
      ]
    })
  );
  const [, g2] = await app.waitForSent(2);
  assert.ok(!g2.prompt.includes('AVAILABLE TOOLS (JSON Schema):'), 'nao deve repetir os schemas na mesma conversa');
  assert.ok(g2.prompt.includes('same tools as earlier in this conversation'));
  assert.ok(g2.prompt.includes('TOOL RESULTS'));
  app.server.deliver({ type: 'done', requestId: g2.requestId, text: 'Esta 22C em SP.', conversationId: 'c_dedup1' });
  const r2 = await (await p2).json();
  assert.strictEqual(r2.choices[0].message.content, 'Esta 22C em SP.');

  // Troca de conversa na aba: deve reenviar os schemas completos
  app.server.deliver({ type: 'ready', loggedIn: true, url: 'https://gemini.google.com/app' });
  const p3 = app.chat(chatBody({ tools: SAMPLE_TOOLS }));
  const [, , g3] = await app.waitForSent(3);
  assert.ok(g3.prompt.includes('AVAILABLE TOOLS (JSON Schema):'), 'deve reenviar schemas em conversa nova');
  app.server.deliver({ type: 'done', requestId: g3.requestId, text: 'ok', conversationId: 'c_other2' });
  assert.strictEqual((await p3).status, 200);
  await app.close();
});

test('allowedExtensionId restringe Origin ao ID exato da extensao', async () => {
  const app = await boot({ allowedExtensionId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });

  const allowed = await fetch(app.url + '/v1/models', {
    headers: { Origin: 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }
  });
  assert.strictEqual(allowed.status, 200);

  const denied = await fetch(app.url + '/v1/models', {
    headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }
  });
  assert.strictEqual(denied.status, 403);
  assert.strictEqual((await denied.json()).error.code, 'origin_not_allowed');
  await app.close();
});

test('tool_choice none desativa o shim mesmo com tools', async () => {
  const app = await boot();
  const pending = app.chat(chatBody({ tools: SAMPLE_TOOLS, tool_choice: 'none' }));
  const [g] = await app.waitForSent(1);
  assert.ok(!g.prompt.includes('TOOL CALLING PROTOCOL'));
  app.server.deliver({ type: 'done', requestId: g.requestId, text: '<tool_call>literal</tool_call>' });
  const res = await pending;
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.choices[0].message.content, '<tool_call>literal</tool_call>');
  assert.strictEqual(body.choices[0].finish_reason, 'stop');
  await app.close();
});

test('tool_choice required e function exigem chamada valida', async () => {
  const app = await boot();
  const p1 = app.chat(chatBody({ tools: SAMPLE_TOOLS, tool_choice: 'required' }));
  const [g1] = await app.waitForSent(1);
  assert.ok(g1.prompt.includes('MUST call one of the available tools'));
  app.server.deliver({ type: 'done', requestId: g1.requestId, text: 'texto sem tool call' });
  const r1 = await p1;
  assert.strictEqual(r1.status, 502);
  assert.strictEqual((await r1.json()).error.code, 'invalid_tool_call');

  const p2 = app.chat(
    chatBody({ tools: SAMPLE_TOOLS, tool_choice: { type: 'function', function: { name: 'get_weather' } } })
  );
  const [, g2] = await app.waitForSent(2);
  assert.ok(g2.prompt.includes('MUST call the tool "get_weather"'));
  app.server.deliver({
    type: 'done',
    requestId: g2.requestId,
    text: '<tool_call>{"name":"get_weather","arguments":{"city":"BH"}}</tool_call>'
  });
  const r2 = await p2;
  assert.strictEqual(r2.status, 200);
  assert.strictEqual((await r2.json()).choices[0].finish_reason, 'tool_calls');
  await app.close();
});

test('response_format json_object e json_schema validam em sync e SSE sem travar', async () => {
  const app = await boot();
  const rf = {
    type: 'json_schema',
    json_schema: {
      name: 'answer',
      schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } }, additionalProperties: false }
    }
  };

  // Sync valido
  const p1 = app.chat(chatBody({ response_format: rf }));
  const [g1] = await app.waitForSent(1);
  assert.ok(g1.prompt.includes('RESPONSE FORMAT PROTOCOL'));
  app.server.deliver({ type: 'done', requestId: g1.requestId, text: '{"ok":true}' });
  const r1 = await p1;
  assert.strictEqual(r1.status, 200);
  assert.strictEqual((await r1.json()).choices[0].message.content, '{"ok":true}');

  // Sync invalido -> 502 invalid_structured_output
  const p2 = app.chat(chatBody({ response_format: { type: 'json_object' } }));
  const [, g2] = await app.waitForSent(2);
  app.server.deliver({ type: 'done', requestId: g2.requestId, text: 'nao e json' });
  const r2 = await p2;
  assert.strictEqual(r2.status, 502);
  assert.strictEqual((await r2.json()).error.code, 'invalid_structured_output');

  // SSE valido
  const p3 = await app.chat(chatBody({ stream: true, response_format: rf }));
  const [, , g3] = await app.waitForSent(3);
  const c3 = p3.text();
  app.server.deliver({ type: 'started', requestId: g3.requestId });
  app.server.deliver({ type: 'delta', requestId: g3.requestId, text: '{"ok":false}' });
  app.server.deliver({ type: 'done', requestId: g3.requestId, text: '{"ok":false}' });
  const raw3 = await c3;
  assert.strictEqual(ssePayloads(raw3).map((p) => p.choices[0].delta.content || '').join(''), '{"ok":false}');

  // SSE invalido -> erro in-band + [DONE]
  const p4 = await app.chat(chatBody({ stream: true, response_format: rf }));
  const [, , , g4] = await app.waitForSent(4);
  const c4 = p4.text();
  app.server.deliver({ type: 'started', requestId: g4.requestId });
  app.server.deliver({ type: 'delta', requestId: g4.requestId, text: '{"ok":"nope"}' });
  app.server.deliver({ type: 'done', requestId: g4.requestId, text: '{"ok":"nope"}' });
  const raw4 = await c4;
  assert.match(raw4, /"code":"invalid_structured_output"/);
  assert.match(raw4, /data: \[DONE\]\n\n$/);
  await app.close();
});
