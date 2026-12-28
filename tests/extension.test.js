/*
 * extension.test.js — unit tests for extension/background.js using node:vm
 * and lightweight mocks for chrome.* APIs (no browser required).
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BG_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function loadBackground(options) {
  const opts = options || {};
  const hostMessages = [];
  const tabMessages = [];
  const timers = [];
  let nextTimerId = 1;
  const listeners = {
    hostMsg: [],
    hostDisconnect: [],
    runtimeMsg: [],
    tabRemoved: [],
    alarm: []
  };

  const port = {
    onMessage: { addListener: (fn) => listeners.hostMsg.push(fn) },
    onDisconnect: { addListener: (fn) => listeners.hostDisconnect.push(fn) },
    postMessage: (msg) => hostMessages.push(msg)
  };

  const tabs = opts.tabs || [{ id: 10, url: 'https://gemini.google.com/app', active: true, discarded: false }];

  const chrome = {
    runtime: {
      lastError: null,
      getManifest: () => ({ version: '0.3.0' }),
      connectNative: () => port,
      onMessage: { addListener: (fn) => listeners.runtimeMsg.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} }
    },
    tabs: {
      query: async () => tabs,
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (opts.onTabSend) return opts.onTabSend(tabId, msg, api);
        return { ok: true };
      },
      onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) }
    },
    scripting: {
      executeScript: async () => {}
    },
    alarms: {
      create: () => {},
      onAlarm: { addListener: (fn) => listeners.alarm.push(fn) }
    }
  };

  const context = {
    chrome,
    console: { info: () => {}, warn: () => {}, error: () => {} },
    Date,
    Map,
    Object,
    String,
    RegExp,
    Math,
    setTimeout: (fn, delay) => {
      const id = nextTimerId++;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    }
  };

  const api = {
    hostMessages,
    tabMessages,
    timers,
    chrome,
    emitHost: (msg) => listeners.hostMsg.forEach((fn) => fn(msg)),
    emitDisconnect: () => listeners.hostDisconnect.forEach((fn) => fn()),
    emitRuntime: (msg, sender) =>
      new Promise((resolve) => {
        listeners.runtimeMsg.forEach((fn) => fn(msg, sender, resolve));
      }),
    emitTabRemoved: (tabId) => listeners.tabRemoved.forEach((fn) => fn(tabId)),
    emitAlarm: (name) => listeners.alarm.forEach((fn) => fn({ name }))
  };

  vm.runInNewContext(BG_SOURCE, context, { filename: 'extension/background.js' });
  return api;
}

test('background: handshake hello -> welcome e backoff exponencial no onDisconnect', () => {
  const bg = loadBackground();
  assert.strictEqual(bg.hostMessages[0].type, 'hello');
  assert.strictEqual(bg.hostMessages[0].version, '0.3.0');

  bg.emitDisconnect();
  const firstReconnect = bg.timers.filter((t) => !t.cleared && t.delay >= 2000).pop();
  assert.strictEqual(firstReconnect.delay, 2000);

  bg.emitDisconnect();
  const secondReconnect = bg.timers.filter((t) => !t.cleared && t.delay >= 2000).pop();
  assert.strictEqual(secondReconnect.delay, 4000);

  bg.emitHost({ type: 'welcome', hostVersion: '0.3.0' });
  bg.emitDisconnect();
  const afterWelcome = bg.timers.filter((t) => !t.cleared && t.delay >= 2000).pop();
  assert.strictEqual(afterWelcome.delay, 2000, 'welcome deve resetar o backoff');
});

test('background: reserva active antes do dispatch (resposta no mesmo tick nao e descartada)', async () => {
  const bg = loadBackground({
    onTabSend: async (tabId, msg, api) => {
      if (msg.type === 'generate') {
        await api.emitRuntime(
          { type: 'error', requestId: msg.requestId, code: 'BUSY', message: 'busy' },
          { tab: { id: tabId, url: 'https://gemini.google.com/app' } }
        );
      }
      return { ok: true };
    }
  });

  bg.emitHost({ type: 'welcome', hostVersion: '0.3.0' });
  bg.emitHost({ type: 'generate', requestId: 'req_tick1', prompt: 'oi' });
  await new Promise((r) => setImmediate(r));

  const err = bg.hostMessages.find((m) => m.type === 'error' && m.requestId === 'req_tick1');
  assert.ok(err, 'erro imediato da aba deve chegar ao host');
  assert.strictEqual(err.code, 'BUSY');
});

test('background: projectTurnMessage remove campos extras e valida imagem', async () => {
  const bg = loadBackground();
  bg.emitHost({ type: 'welcome', hostVersion: '0.3.0' });
  bg.emitHost({ type: 'generate', requestId: 'req_proj1', prompt: 'foto' });
  await new Promise((r) => setImmediate(r));

  await bg.emitRuntime(
    {
      type: 'done',
      requestId: 'req_proj1',
      text: 'ok',
      attribution: 'weird',
      conversationId: 'c_1',
      source: 'gemini-bridge-page',
      nonce: 'secret',
      extraField: 'should-not-cross',
      image: { mime: 'image/svg+xml', base64: 'YWJj' }
    },
    { tab: { id: 10, url: 'https://gemini.google.com/app' } }
  );

  const done = bg.hostMessages.find((m) => m.type === 'done' && m.requestId === 'req_proj1');
  assert.ok(done);
  assert.strictEqual(done.attribution, 'wire');
  assert.strictEqual(done.image, null, 'MIME fora da allowlist deve ser descartado');
  assert.strictEqual('source' in done, false);
  assert.strictEqual('nonce' in done, false);
  assert.strictEqual('extraField' in done, false);
});

test('background: contadores stats refletem descartes e sobem no pong', async () => {
  const bg = loadBackground();
  bg.emitHost({ type: 'welcome', hostVersion: '0.3.0' });

  // Mensagem com texto sem pedido ativo => droppedNoEntry + unsolicitedTurns
  await bg.emitRuntime(
    { type: 'delta', requestId: 'req_ghost', text: 'texto perdido' },
    { tab: { id: 10, url: 'https://gemini.google.com/app' } }
  );

  // Mensagem sem requestId string => droppedBadShape
  await bg.emitRuntime(
    { type: 'delta', requestId: 123, text: 'ruim' },
    { tab: { id: 10, url: 'https://gemini.google.com/app' } }
  );

  // Pedido na aba 10, resposta da aba 99 => droppedForeignTab
  bg.emitHost({ type: 'generate', requestId: 'req_tab10', prompt: 'oi' });
  await new Promise((r) => setImmediate(r));
  await bg.emitRuntime(
    { type: 'done', requestId: 'req_tab10', text: 'invasao' },
    { tab: { id: 99, url: 'https://gemini.google.com/app' } }
  );

  bg.emitHost({ type: 'ping' });
  const pong = bg.hostMessages.find((m) => m.type === 'pong');
  assert.ok(pong);
  assert.strictEqual(pong.stats.droppedNoEntry, 1);
  assert.strictEqual(pong.stats.unsolicitedTurns, 3);
  assert.strictEqual(pong.stats.droppedBadShape, 1);
  assert.strictEqual(pong.stats.droppedForeignTab, 1);
});

test('background: fechar a aba em voo envia TAB_CLOSED ao host', async () => {
  const bg = loadBackground();
  bg.emitHost({ type: 'welcome', hostVersion: '0.3.0' });
  bg.emitHost({ type: 'generate', requestId: 'req_close1', prompt: 'oi' });
  await new Promise((r) => setImmediate(r));

  bg.emitTabRemoved(10);
  const err = bg.hostMessages.find((m) => m.type === 'error' && m.requestId === 'req_close1');
  assert.ok(err);
  assert.strictEqual(err.code, 'TAB_CLOSED');
});
