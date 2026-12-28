#!/usr/bin/env node
/*
 * check_sse_contract.js — validates a local OpenAI-compatible HTTP/SSE server.
 * Zero external dependencies (Node >= 18.17).
 *
 * Usage:
 *   node check_sse_contract.js --base http://127.0.0.1:8765 [--model gemini-auto]
 *                              [--token SECRET] [--with-tools] [--json] [--help]
 */
'use strict';

const http = require('node:http');
const https = require('node:https');

function parseArgs(argv) {
  const out = {
    base: 'http://127.0.0.1:8765',
    model: 'gemini-auto',
    prompt: 'Responda apenas: ok',
    token: process.env.GEMINI_BRIDGE_TOKEN || null,
    withTools: false,
    json: false,
    help: false
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--with-tools') out.withTools = true;
    else if (a === '--base' && argv[i + 1]) out.base = argv[++i];
    else if (a.startsWith('--base=')) out.base = a.slice(7);
    else if (a === '--model' && argv[i + 1]) out.model = argv[++i];
    else if (a.startsWith('--model=')) out.model = a.slice(8);
    else if (a === '--prompt' && argv[i + 1]) out.prompt = argv[++i];
    else if (a.startsWith('--prompt=')) out.prompt = a.slice(9);
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a.startsWith('--token=')) out.token = a.slice(8);
    else throw new Error('unknown argument: ' + a);
  }
  out.base = out.base.replace(/\/+$/, '');
  return out;
}

function request(urlStr, options) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: (options && options.method) || 'GET',
        headers: (options && options.headers) || {},
        timeout: (options && options.timeoutMs) || 120000
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        );
      }
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (options && options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function parseSSE(raw) {
  const events = [];
  let done = false;
  for (const block of raw.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (!line) continue;
    const data = line.slice(6).trim();
    if (data === '[DONE]') {
      done = true;
      continue;
    }
    events.push(JSON.parse(data));
  }
  return { events, done };
}

function hasExactHalfDuplication(text) {
  const t = String(text || '');
  return t.length >= 4 && t.length % 2 === 0 && t.slice(0, t.length / 2) === t.slice(t.length / 2);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log(
      'Usage: node check_sse_contract.js --base http://127.0.0.1:8765 [--model ID] [--token TOKEN] [--prompt TEXT] [--with-tools] [--json]'
    );
    return;
  }

  const headers = (extra) => {
    const h = Object.assign({}, extra || {});
    if (args.token) h.Authorization = 'Bearer ' + args.token;
    return h;
  };

  const results = [];
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: detail || 'ok' });
    } catch (e) {
      results.push({ name, ok: false, detail: e && e.message ? e.message : String(e) });
    }
  };

  await check('GET /v1/models', async () => {
    const res = await request(args.base + '/v1/models', { headers: headers() });
    if (res.status !== 200) throw new Error('expected 200, got ' + res.status);
    const body = JSON.parse(res.body);
    if (body.object !== 'list' || !Array.isArray(body.data)) throw new Error('invalid models payload');
    if (!body.data.some((m) => m && m.id === args.model)) throw new Error('model missing: ' + args.model);
    return body.data.length + ' model(s)';
  });

  await check('POST /v1/models -> 405', async () => {
    const res = await request(args.base + '/v1/models', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: '{}'
    });
    if (res.status !== 405) throw new Error('expected 405, got ' + res.status);
  });

  await check('POST invalid Content-Type -> 415', async () => {
    const res = await request(args.base + '/v1/chat/completions', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: '{}'
    });
    if (res.status !== 415) throw new Error('expected 415, got ' + res.status);
  });

  await check('POST unknown model -> 404 model_not_found', async () => {
    const res = await request(args.base + '/v1/chat/completions', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: 'does-not-exist', messages: [{ role: 'user', content: 'x' }] })
    });
    if (res.status !== 404) throw new Error('expected 404, got ' + res.status);
    const body = JSON.parse(res.body);
    if (!body.error || body.error.code !== 'model_not_found') throw new Error('missing model_not_found code');
  });

  await check('POST /v1/chat/completions (sync)', async () => {
    const res = await request(args.base + '/v1/chat/completions', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: args.model, messages: [{ role: 'user', content: args.prompt }] })
    });
    if (res.status !== 200) throw new Error('expected 200, got ' + res.status + ': ' + res.body.slice(0, 120));
    const body = JSON.parse(res.body);
    const content = body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content;
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty content');
    return 'len=' + content.length;
  });

  await check('POST /v1/chat/completions (SSE)', async () => {
    const res = await request(args.base + '/v1/chat/completions', {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ model: args.model, stream: true, messages: [{ role: 'user', content: args.prompt }] })
    });
    if (res.status !== 200) throw new Error('expected 200, got ' + res.status);
    if (!/^text\/event-stream/i.test(String(res.headers['content-type'] || ''))) {
      throw new Error('wrong content-type: ' + res.headers['content-type']);
    }
    const { events, done } = parseSSE(res.body);
    if (!done) throw new Error('missing data: [DONE]');
    if (!events.length) throw new Error('no SSE chunks');
    if (events.some((e) => e.error)) throw new Error('in-band error: ' + JSON.stringify(events.find((e) => e.error).error));
    const firstDelta = events[0].choices && events[0].choices[0] && events[0].choices[0].delta;
    if (!firstDelta || firstDelta.role !== 'assistant') throw new Error('first chunk missing role=assistant');
    const content = events.map((e) => (e.choices && e.choices[0] && e.choices[0].delta && e.choices[0].delta.content) || '').join('');
    if (!content.trim()) throw new Error('empty SSE content');
    if (hasExactHalfDuplication(content)) throw new Error('possible duplicated SSE delta content: ' + JSON.stringify(content));
    const lastFinish = events[events.length - 1].choices && events[events.length - 1].choices[0] && events[events.length - 1].choices[0].finish_reason;
    if (lastFinish !== 'stop') throw new Error('expected final finish_reason=stop, got ' + lastFinish);
    return 'chunks=' + events.length + ' len=' + content.length;
  });

  if (args.withTools) {
    const toolDef = [
      {
        type: 'function',
        function: {
          name: 'get_time',
          description: 'Return current time for a timezone',
          parameters: {
            type: 'object',
            properties: { timezone: { type: 'string' } },
            required: ['timezone'],
            additionalProperties: false
          }
        }
      }
    ];
    const toolMessages = [{ role: 'user', content: 'Call get_time with timezone America/Sao_Paulo.' }];

    await check('POST tools (sync)', async () => {
      const res = await request(args.base + '/v1/chat/completions', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ model: args.model, tools: toolDef, tool_choice: 'required', messages: toolMessages })
      });
      if (res.status !== 200) throw new Error('expected 200, got ' + res.status + ': ' + res.body.slice(0, 160));
      const choice = JSON.parse(res.body).choices[0];
      if (choice.finish_reason !== 'tool_calls') throw new Error('expected finish_reason=tool_calls');
      const call = choice.message && choice.message.tool_calls && choice.message.tool_calls[0];
      if (!call || call.type !== 'function' || !call.function || call.function.name !== 'get_time') {
        throw new Error('invalid tool_call payload');
      }
      JSON.parse(call.function.arguments);
      return 'call=' + call.function.name;
    });

    await check('POST tools (SSE)', async () => {
      const res = await request(args.base + '/v1/chat/completions', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ model: args.model, stream: true, tools: toolDef, tool_choice: 'required', messages: toolMessages })
      });
      if (res.status !== 200) throw new Error('expected 200, got ' + res.status);
      const { events, done } = parseSSE(res.body);
      if (!done) throw new Error('missing data: [DONE]');
      const callEvent = events.find((e) => e.choices && e.choices[0] && e.choices[0].delta && Array.isArray(e.choices[0].delta.tool_calls));
      if (!callEvent) throw new Error('missing tool_calls chunk');
      const tc = callEvent.choices[0].delta.tool_calls[0];
      if (tc.type !== 'function') throw new Error('missing type=function on SSE tool_call chunk');
      JSON.parse(tc.function.arguments);
      const finish = events.find((e) => e.choices && e.choices[0] && e.choices[0].finish_reason === 'tool_calls');
      if (!finish) throw new Error('missing finish_reason=tool_calls');
      return 'sse-call=' + tc.function.name;
    });
  }

  const failed = results.filter((r) => !r.ok).length;
  if (args.json) {
    console.log(JSON.stringify({ base: args.base, ok: failed === 0, failed, results }, null, 2));
  } else {
    for (const r of results) {
      console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + '  (' + r.detail + ')');
    }
    console.log('\nSummary: ' + (results.length - failed) + '/' + results.length + ' passed');
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error('ERROR: ' + (e && e.message ? e.message : e));
  process.exit(2);
});
