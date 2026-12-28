/*
 * server.js — the local OpenAI-compatible surface.
 *
 * Split from host.js on purpose: this file is pure HTTP + queueing and is unit
 * tested against a fake extension channel (tests/api.test.js), while host.js only
 * speaks the native messaging framing. No I/O in here touches the browser.
 *
 * Scope of v1 (see README for the why):
 *   - text and generated images, no tool calling, no history replay;
 *   - `model` is validated but not selectable: the bridge always uses whatever
 *     model the Gemini web app currently has selected, so advertising model
 *     switching would be a lie;
 *   - one turn in flight at a time: Gemini's web channel is per conversation, and
 *     concurrent turns in one tab interleave in the UI.
 */
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Turning the image token Gemini writes into a URL we serve is its own problem
// (and its own unit tests): see native-host/image-text.js.
const { mergeImage, stripImageTokens, imageMarkdown, createPlaceholderScrubber } = require('./image-text.js');
const {
  normalizeTools,
  normalizeToolChoice,
  normalizeResponseFormat,
  validateStructuredOutput,
  extractSystemText,
  textSignature,
  composePrompt,
  parseToolResponse,
  toolsSignature
} = require('./tool-shim.js');

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8765,
  queueLimit: 8,
  // Generated images: the page holds their bytes in a blob URL, so the content
  // script reads them and sends base64; the host stores them so the reply can
  // point at a URL that outlives the tab.
  imageDir: null, // null -> <tmpdir>/gemini-bridge-images
  maxImageBytes: 4 * 1024 * 1024,
  maxImageFiles: 100,
  requestTimeoutMs: 180000,
  bodyLimit: 1024 * 1024,
  maxPromptChars: 200000,
  // Upper bound on the text one turn may accumulate. A page (or a broken parser) that
  // streams forever must not be able to grow this process without limit.
  maxTurnBytes: 4 * 1024 * 1024,
  // Optional shared secret. Unset (the default) keeps the API open to loopback clients,
  // which is what the OpenAI SDKs pointed at this host expect; set, every /v1 request must
  // carry `Authorization: Bearer <token>`. See README "Threat model".
  authToken: null,
  allowedExtensionId: null,
  modelId: 'gemini-auto',
  version: '0.0.0',
  log: () => {}
};

const EXT_ERROR_MAP = {
  NO_TAB: [503, 'api_error', 'bridge_unavailable'],
  HOST_DISCONNECTED: [503, 'api_error', 'bridge_unavailable'],
  BAD_MESSAGE: [502, 'api_error', 'protocol_error'],
  BUSY: [502, 'api_error', 'tab_busy'],
  NO_EDITOR: [502, 'api_error', 'ui_unavailable'],
  INSERT_FAILED: [502, 'api_error', 'ui_failed'],
  SEND_FAILED: [502, 'api_error', 'ui_failed'],
  // The app opened a turn whose write body did not carry the prompt: either the
  // text never reached the editor model or someone typed in the tab mid-turn.
  EMPTY_SUBMIT: [502, 'api_error', 'ui_failed'],
  // Positively identified as someone else's turn: the answer is in the tab, for whoever
  // typed it, and must not be handed to this client (409 = the conflict it is).
  FOREIGN_TURN: [409, 'api_error', 'tab_conflict'],
  DECODE_ERROR: [502, 'api_error', 'protocol_error'],
  TAB_CLOSED: [502, 'api_error', 'tab_closed'],
  TIMEOUT: [504, 'api_error', 'upstream_timeout'],
  ABORTED: [499, 'api_error', 'aborted'],
  EMPTY_RESPONSE: [502, 'api_error', 'empty_response'],
  RESPONSE_TOO_LARGE: [502, 'api_error', 'response_too_large']
};

/** Message types that belong to one in-flight turn: anything else is host-level traffic. */
const TURN_TYPES = { started: true, delta: true, done: true, error: true };

function oaiError(message, type, code, param) {
  const error = { message, type, code };
  if (param) error.param = param;
  else error.param = null;
  return { error };
}

function estimateTokens(text) {
  // No tokenizer for Gemini's web channel exists; chars/4 is the usual rough
  // proxy. Reported as an estimate so clients that display cost have something.
  return Math.max(1, Math.ceil(String(text || '').length / 4));
}

const IMAGE_MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const IMAGE_NAME_RE = /^[a-f0-9]{16}\.(png|jpg|webp)$/;

/**
 * Store a generated image sent by the content script. Returns null (and the turn
 * carries on as text) when the payload is not an image we can serve.
 */
function saveImage(image, dir, maxBytes, maxFiles) {
  const ext = IMAGE_MIME_EXT[String((image && image.mime) || '').toLowerCase()];
  if (!ext || typeof image.base64 !== 'string' || !image.base64) return null;
  const bytes = Buffer.from(image.base64, 'base64');
  if (!bytes.length || bytes.length > maxBytes) return null;
  const file = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.' + ext;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Content-addressed name: the same image twice is one file, and a rewritten
    // file can never be a half-written one.
    const fullPath = path.join(dir, file);
    if (!fs.existsSync(fullPath)) fs.writeFileSync(fullPath, bytes, { mode: 0o600 });
    if (typeof maxFiles === 'number' && maxFiles > 0) {
      try {
        const entries = fs
          .readdirSync(dir)
          .filter((name) => IMAGE_NAME_RE.test(name))
          .map((name) => {
            const p = path.join(dir, name);
            return { name, path: p, mtimeMs: fs.statSync(p).mtimeMs };
          });
        if (entries.length > maxFiles) {
          entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
          const removeCount = entries.length - maxFiles;
          for (let i = 0; i < removeCount; i++) {
            if (entries[i].name !== file) fs.unlinkSync(entries[i].path);
          }
        }
      } catch (e) {
        /* pruning is best-effort */
      }
    }
  } catch (e) {
    return null;
  }
  return { file, mime: image.mime, bytes: bytes.length };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string')
        parts.push(part.text);
    }
    return parts.join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function createServer(options) {
  const opts = Object.assign({}, DEFAULTS, options || {});
  const log = opts.log;
  const startedAtSec = Math.floor(Date.now() / 1000);

  const state = {
    channel: null,
    extension: { connected: false, loggedIn: false, url: null, lastSeen: null, extensionVersion: null },
    inflight: null,
    queue: [],
    draining: false,
    lastContext: { conversationId: null, toolsSignature: null, systemSignature: null },
    // Traffic the host itself refused, plus whatever the extension reports about its own
    // side (it sends its counters on hello/ping). "The client never got an answer" has to
    // have a number to point at from /health; a silent drop is indistinguishable from a
    // client bug.
    stats: { droppedUnknownRequest: 0, timedOutTurns: 0, extension: null }
  };

  const server = http.createServer(handle);

  /**
   * Counters the extension keeps about the traffic IT refused. Tiny, and they ride on
   * hello/ping, so /health shows both sides of the bridge's losses — the "some messages
   * never arrived" complaint needs a number on each side to be debuggable at all.
   */
  function takeExtensionStats(msg) {
    if (!msg || !msg.stats || typeof msg.stats !== 'object') return;
    const num = (v) => (typeof v === 'number' && v >= 0 ? v : 0);
    state.stats.extension = {
      droppedNoEntry: num(msg.stats.droppedNoEntry),
      droppedForeignTab: num(msg.stats.droppedForeignTab),
      droppedBadShape: num(msg.stats.droppedBadShape),
      unsolicitedTurns: num(msg.stats.unsolicitedTurns),
      at: num(msg.stats.at) || null
    };
  }

  /** Where generated images are stored. On a tmpfs they do not survive a reboot. */
  function imageDir() {
    return opts.imageDir || path.join(os.tmpdir(), 'gemini-bridge-images');
  }

  /**
   * Serve a stored generated image. The name is validated against a strict
   * content-addressed pattern, so a request can never walk out of imageDir.
   */
  function serveImage(res, name) {
    if (!IMAGE_NAME_RE.test(name)) {
      return fail(res, 404, 'unknown image', 'not_found', 'invalid_request_error');
    }
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(imageDir(), name));
    } catch (e) {
      return fail(
        res,
        404,
        'image is no longer on disk (the images directory is cleared on reboot)',
        'not_found',
        'invalid_request_error'
      );
    }
    const mime = IMAGE_EXT_MIME[name.split('.').pop()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store'
    });
    res.end(bytes);
  }

  /* ------------------------------------------------------------ channel glue */

  function attach(channel) {
    if (!channel || typeof channel.send !== 'function') throw new Error('attach needs { send }');
    state.channel = channel;
  }

  function detach() {
    const job = state.inflight;
    state.channel = null;
    state.extension = { connected: false, loggedIn: false, url: null, lastSeen: null, extensionVersion: null };
    state.lastContext = { conversationId: null, toolsSignature: null, systemSignature: null };
    if (job) settle(job, { error: { status: 503, code: 'bridge_unavailable', message: 'extension disconnected' } });
    for (const queued of state.queue.splice(0)) {
      settle(queued, { error: { status: 503, code: 'bridge_unavailable', message: 'extension disconnected' } });
    }
  }

  function deliver(msg) {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'pong' || msg.type === 'ping') return void takeExtensionStats(msg);
    if (msg.type === 'stats') return void takeExtensionStats(msg);
    if (msg.type === 'hello') {
      state.extension.connected = true;
      state.extension.lastSeen = Date.now();
      if (typeof msg.version === 'string') state.extension.extensionVersion = msg.version;
      takeExtensionStats(msg);
      log('bridge', 'extension connected (v' + (msg.version || '?') + ')');
      // Acknowledge the handshake: the extension retries `hello` until it sees
      // this, because a message posted during service-worker startup can be lost.
      if (state.channel) {
        state.channel.send({ type: 'welcome', hostVersion: opts.version, at: Date.now() });
      }
      return;
    }
    if (msg.type === 'ready') {
      const nextUrl = msg.url || null;
      if (state.lastContext.conversationId) {
        const slug = state.lastContext.conversationId.replace(/^c_/, '');
        if (!nextUrl || !nextUrl.includes(slug)) {
          state.lastContext = { conversationId: null, toolsSignature: null, systemSignature: null };
        }
      }
      state.extension = {
        connected: true,
        loggedIn: !!msg.loggedIn,
        url: nextUrl,
        lastSeen: Date.now(),
        extensionVersion: state.extension.extensionVersion || null
      };
      log('bridge', 'tab ready: loggedIn=' + state.extension.loggedIn + ' ' + (state.extension.url || ''));
      return;
    }
    const job = state.inflight;
    // Late or foreign ids are dropped: the queue is serial, so only the in-flight
    // job can legitimately produce traffic.
    if (!job || msg.requestId !== job.id) {
      if (TURN_TYPES[msg.type]) {
        state.stats.droppedUnknownRequest++;
        const text = typeof msg.text === 'string' ? msg.text : '';
        log(
          'drop',
          msg.type +
            ' ' +
            (msg.requestId || '?') +
            (job ? ' (in-flight request is ' + job.id + ')' : ' (no turn in flight)') +
            (text ? ' carrying ' + text.length + ' chars of text nobody asked for' : '')
        );
      }
      return;
    }

    switch (msg.type) {
      case 'started':
        job.started = true;
        if (job.onStarted) job.onStarted();
        return;
      case 'delta': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        if (!text) return;
        job.deltas.push(text);
        job.bytes += text.length;
        if (job.bytes > opts.maxTurnBytes) {
          return settle(job, {
            error: {
              status: 502,
              code: 'response_too_large',
              type: 'api_error',
              message: 'this turn passed ' + opts.maxTurnBytes + ' bytes of text; refusing to keep growing'
            }
          });
        }
        if (job.stream && !job.holdForValidation) {
          // With tool/structured turns we retain deltas until done so we don't leak a
          // partial tool_call or invalid JSON into the stream. Plain-text turns keep streaming now.
          const safe = job.scrub.push(text);
          if (safe) job.write(job, safe);
        }
        return;
      }
      case 'done': {
        const accumulated = job.deltas.join('');
        let text = typeof msg.text === 'string' && msg.text.length ? msg.text : accumulated;
        let image = null;
        if (msg.image && typeof msg.image.base64 === 'string') {
          const saved = saveImage(msg.image, imageDir(), opts.maxImageBytes, opts.maxImageFiles);
          if (saved) {
            const url = job.base + '/v1/images/' + saved.file + job.imageQuery;
            text = mergeImage(text, url);
            image = { file: saved.file, mime: saved.mime, bytes: saved.bytes, url };
          }
        }
        // No image to serve (capture failed, too large, unusable payload): drop the
        // token rather than hand the client a link that 404s.
        if (!image) text = stripImageTokens(text).trim();
        if (!text) {
          return settle(job, {
            error: { status: 502, code: 'empty_response', message: 'Gemini returned an empty turn' }
          });
        }
        // `attribution` is the extension's answer to "was this turn really ours?" (wire =
        // a write body carried the prompt, late = text arrived and no write was seen).
        // It travels to the client because an intermittent matching failure is otherwise
        // invisible: the answer looks completely normal.
        const attribution = msg.attribution === 'late' ? 'late' : 'wire';
        if (attribution === 'late') log('turn', 'delivered with weak attribution: ' + job.id);
        if (msg.conversationId) {
          const sameConv = msg.conversationId === state.lastContext.conversationId;
          state.lastContext = {
            conversationId: msg.conversationId,
            toolsSignature: job.toolsSignature || (sameConv ? state.lastContext.toolsSignature : null),
            systemSignature: job.systemSignature || (sameConv ? state.lastContext.systemSignature : null)
          };
        }
        return settle(job, {
          text,
          meta: {
            conversationId: msg.conversationId || null,
            responseId: msg.responseId || null,
            candidateId: msg.candidateId || null,
            attribution,
            image
          }
        });
      }
      case 'error': {
        const [status, type, code] = EXT_ERROR_MAP[msg.code] || [502, 'api_error', 'upstream_error'];
        log('turn', 'failed with ' + (msg.code || '?') + ': ' + (msg.message || ''));
        return settle(job, {
          error: { status, code, type, message: msg.message || 'extension reported an error (' + msg.code + ')' }
        });
      }
      default:
        return;
    }
  }

  /* -------------------------------------------------------------- queueing */

  function enqueue(job) {
    if (!state.channel) {
      return {
        error: {
          status: 503,
          code: 'bridge_unavailable',
          message:
            'the browser bridge is not connected: load the extension and keep a signed-in Gemini tab open'
        }
      };
    }
    if (state.inflight || state.queue.length) {
      if (state.queue.length >= opts.queueLimit) {
        return {
          error: {
            status: 429,
            code: 'queue_full',
            message: 'bridge queue is full (' + state.queue.length + ' waiting); retry shortly',
            retryAfter: 1
          }
        };
      }
      state.queue.push(job);
      job.onQueued && job.onQueued(state.queue.length);
      return { queued: true };
    }
    start(job);
    return { started: true };
  }

  /**
   * Same admission check as enqueue(), but without committing. Callers need it to
   * decide whether they may still send a real HTTP status code, which matters for
   * SSE: once the 200 and its headers are on the wire, errors can only be reported
   * in-band.
   */
  function reserve() {
    if (!state.channel) {
      return { status: 503, code: 'bridge_unavailable', message: 'the browser bridge is not connected: load the extension and keep a signed-in Gemini tab open' };
    }
    if (state.inflight || state.queue.length) {
      if (state.queue.length >= opts.queueLimit) {
        return {
          status: 429,
          code: 'queue_full',
          message: 'bridge queue is full (' + state.queue.length + ' waiting); retry shortly',
          retryAfter: 1
        };
      }
    }
    return null;
  }

  function start(job) {
    state.inflight = job;
    job.startedAt = Date.now();
    job.timer = setTimeout(() => {
      // Stop the turn in the tab as well. Settling alone left the tab generating: the next
      // request then met a busy composer and failed too, so a single stuck turn used to
      // cost the *following* request its answer.
      state.stats.timedOutTurns++;
      if (state.channel) {
        try {
          state.channel.send({ type: 'abort', requestId: job.id });
        } catch (e) {
          /* channel gone: nothing to abort */
        }
      }
      settle(job, {
        error: {
          status: 504,
          code: 'upstream_timeout',
          message: 'no complete turn from the browser within ' + opts.requestTimeoutMs + 'ms'
        }
      });
    }, opts.requestTimeoutMs);
    try {
      state.channel.send({ type: 'generate', requestId: job.id, prompt: job.prompt });
    } catch (e) {
      settle(job, {
        error: { status: 503, code: 'bridge_unavailable', message: 'could not reach the extension: ' + e.message }
      });
    }
  }

  function pump() {
    if (state.inflight || !state.queue.length) return;
    start(state.queue.shift());
  }

  function settle(job, outcome) {
    if (job.finished) return;
    job.finished = true;
    clearTimeout(job.timer);
    if (state.inflight === job) state.inflight = null;
    // settle before pumping so the response of the finished turn is written first
    try {
      job.resolve(outcome);
    } catch (e) {
      log('error', 'resolve failed: ' + e.message);
    }
    pump();
  }

  function cancel(job) {
    if (job.finished) return;
    const queued = state.queue.indexOf(job);
    if (queued >= 0) {
      state.queue.splice(queued, 1);
      job.finished = true;
      clearTimeout(job.timer);
      return;
    }
    if (state.channel) {
      try {
        state.channel.send({ type: 'abort', requestId: job.id });
      } catch (e) {
        /* channel gone; nothing to abort */
      }
    }
    settle(job, { error: { status: 499, code: 'aborted', message: 'client closed the request' } });
  }

  /* ---------------------------------------------------------------- HTTP */

  function writeJson(res, status, body, extraHeaders) {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(
      status,
      Object.assign(
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payload.length
        },
        extraHeaders || {}
      )
    );
    res.end(payload);
  }

  function fail(res, status, message, code, type, param, extraHeaders) {
    writeJson(res, status, oaiError(message, type || 'invalid_request_error', code, param), extraHeaders);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      let rejected = false;
      req.on('data', (c) => {
        size += c.length;
        if (size > opts.bodyLimit) {
          if (!rejected) {
            rejected = true;
            // Keep draining instead of destroying the socket: the client still
            // needs to receive the 413. We simply stop buffering.
            reject({
              status: 413,
              code: 'body_too_large',
              message: 'request body over ' + opts.bodyLimit + ' bytes'
            });
          }
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!rejected) resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', (e) => {
        if (!rejected) reject({ status: 400, code: 'invalid_request', message: e.message });
      });
    });
  }

  function parseChatRequest(body) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      throw { status: 400, code: 'invalid_json', message: 'request body is not valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw { status: 400, code: 'invalid_request', message: 'request body must be a JSON object' };
    }
    if (typeof parsed.model !== 'string' || !parsed.model) {
      throw { status: 400, code: 'invalid_request', message: "'model' is required", param: 'model' };
    }
    if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) {
      throw {
        status: 400,
        code: 'invalid_request',
        message: "'messages' must be a non-empty array",
        param: 'messages'
      };
    }
    const last = parsed.messages[parsed.messages.length - 1];
    if (!last || (last.role !== 'user' && last.role !== 'tool')) {
      throw {
        status: 400,
        code: 'invalid_request',
        message: "the last message must have role 'user' or 'tool'",
        param: 'messages'
      };
    }
    const tools = normalizeTools(parsed.tools);
    const toolChoice = normalizeToolChoice(parsed.tool_choice, tools);
    const responseFormat = normalizeResponseFormat(parsed.response_format);
    const effectiveTools = toolChoice.mode === 'none' ? [] : tools;
    const lastUser = parsed.messages.filter((m) => m && m.role === 'user').pop();
    const userPrompt = lastUser ? contentToText(lastUser.content) : '';
    if (!userPrompt) {
      throw {
        status: 400,
        code: 'invalid_request',
        message: 'the last user message has no text content',
        param: 'messages'
      };
    }
    if (last.role === 'tool') {
      if (!effectiveTools.length || typeof last.tool_call_id !== 'string' || !last.tool_call_id) {
        throw {
          status: 400,
          code: 'invalid_request',
          message: 'a tool result needs non-empty tools and tool_call_id',
          param: 'messages'
        };
      }
    }
    const sysText = extractSystemText(parsed.messages, contentToText);
    const sysSig = sysText ? textSignature(sysText) : null;
    const toolsSig = effectiveTools.length ? toolsSignature(effectiveTools) : null;
    const sameConv = !!(
      state.lastContext.conversationId &&
      (!state.extension.url || state.extension.url.includes(state.lastContext.conversationId.replace(/^c_/, '')))
    );
    const compactProtocol = !!(toolsSig && sameConv && state.lastContext.toolsSignature === toolsSig);
    const includeSystem = !!(sysText && (!sameConv || state.lastContext.systemSignature !== sysSig));
    const prompt = composePrompt(parsed.messages, tools, contentToText, {
      compactProtocol,
      toolChoice,
      responseFormat,
      includeSystem
    });
    if (prompt.length > opts.maxPromptChars) {
      throw {
        status: 400,
        code: 'invalid_request',
        message: 'prompt over ' + opts.maxPromptChars + ' characters',
        param: 'messages'
      };
    }
    return {
      model: parsed.model,
      prompt,
      tools: effectiveTools,
      toolChoice,
      responseFormat,
      toolsSignature: toolsSig,
      systemSignature: sysSig,
      stream: parsed.stream === true,
      // OpenAI-compatible clients (Vibe, the official SDKs) ask for a final
      // usage-only chunk; without it they treat the reply as unusable.
      includeUsage: !!(parsed.stream_options && parsed.stream_options.include_usage)
    };
  }

  /** Constant-time compare: a byte-by-byte one leaks the length of a shared secret. */
  function safeEqual(a, b) {
    const ab = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ab.length !== bb.length) return false;
    return crypto.timingSafeEqual(ab, bb);
  }

  function tokenMatches(req, target) {
    if (!opts.authToken) return true;
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
    if (safeEqual(bearer ? bearer[1].trim() : '', opts.authToken)) return true;
    // The query form exists solely for generated images: an <img> tag cannot send headers.
    if (target.pathname.indexOf('/v1/images/') === 0) {
      const query = target.searchParams.get('token');
      return safeEqual(query || '', opts.authToken);
    }
    return false;
  }

  function guard(req, target) {
    // Defence in depth behind the loopback bind: if the bind ever widens (a `host` option
    // set to 0.0.0.0 for a container test, say), this is what still refuses the rest of
    // the network instead of quietly exposing a signed-in Gemini session.
    const addr = (req.socket && req.socket.remoteAddress) || '';
    if (addr && addr !== '127.0.0.1' && addr !== '::1' && addr !== '::ffff:127.0.0.1') {
      return { status: 403, code: 'peer_not_allowed', message: 'request did not come from loopback' };
    }
    const host = req.headers.host || '';
    // Any name other than loopback means the request came from a DNS name that
    // resolves here (DNS rebinding), not from a local client.
    if (host && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
      return { status: 403, code: 'host_not_allowed', message: 'unexpected Host header: ' + host };
    }
    // A browser page other than our own extension must not be able to drive this
    // API; programmatic clients (curl, SDKs) send no Origin at all.
    const origin = req.headers.origin;
    if (origin) {
      const originAllowed = opts.allowedExtensionId
        ? origin.toLowerCase().replace(/\/$/, '') === 'chrome-extension://' + String(opts.allowedExtensionId).toLowerCase()
        : /^chrome-extension:\/\//i.test(origin);
      if (!originAllowed) {
        return { status: 403, code: 'origin_not_allowed', message: 'unexpected Origin header: ' + origin };
      }
    }
    if (req.method === 'POST') {
      // A body that will be JSON.parse'd has to say it is JSON. Absent is tolerated
      // (minimal clients), wrong is not: that is the shape of a no-CORS form post from a
      // page, and this API does not take one.
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct && ct !== 'application/json') {
        return {
          status: 415,
          code: 'unsupported_media_type',
          message: 'expected Content-Type: application/json, got ' + ct
        };
      }
    }
    if (target.pathname !== '/health' && !tokenMatches(req, target)) {
      return {
        status: 401,
        code: 'invalid_api_key',
        message: 'this bridge requires Authorization: Bearer <token> (GEMINI_BRIDGE_TOKEN)'
      };
    }
    return null;
  }

  function handle(req, res) {
    // A client can vanish at any moment (curl ^C, SDK timeout, our own abort
    // tests). Write failures are not errors worth crashing the host over.
    res.on('error', () => {});
    let target;
    try {
      target = new URL(req.url, 'http://127.0.0.1');
    } catch (e) {
      return fail(res, 400, 'malformed request target', 'invalid_request');
    }
    // Guard before anything is parsed or logged: an unauthorised request must cost the
    // host nothing and must not be visible in the log as if it were legitimate traffic.
    const denied = guard(req, target);
    if (denied) return fail(res, denied.status, denied.message, denied.code, 'invalid_request_error');
    const path = target.pathname;
    log('http', req.method + ' ' + path);

    if (path === '/health') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      return writeJson(res, 200, {
        ok: true,
        version: opts.version,
        extension: state.extension,
        inflight: state.inflight ? state.inflight.id : null,
        queued: state.queue.length,
        queueLimit: opts.queueLimit,
        authRequired: !!opts.authToken,
        drops: state.stats
      });
    }

    if (path.indexOf('/v1/images/') === 0) {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      return serveImage(res, path.slice('/v1/images/'.length));
    }

    if (path === '/v1/models') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET');
      return writeJson(res, 200, { object: 'list', data: listModels() });
    }

    if (path === '/v1/chat/completions') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      return handleChat(req, res);
    }

    return fail(res, 404, "unknown path '" + path + "'", 'not_found', 'invalid_request_error');
  }

  function methodNotAllowed(res, allow) {
    return fail(res, 405, 'method not allowed', 'method_not_allowed', 'invalid_request_error', null, {
      Allow: allow
    });
  }

  function listModels() {
    return [
      {
        id: opts.modelId,
        object: 'model',
        created: startedAtSec,
        owned_by: 'google-web-bridge'
      }
    ];
  }

  async function handleChat(req, res) {
    let parsed;
    try {
      parsed = parseChatRequest(await readBody(req));
    } catch (e) {
      const status = e.status || 400;
      return fail(
        res,
        status,
        e.message,
        e.code || 'invalid_request',
        'invalid_request_error',
        e.param,
        // The rest of an oversized body is still in flight: do not keep the
        // connection open for a request we already rejected.
        status === 413 ? { Connection: 'close' } : undefined
      );
    }

    if (parsed.model !== opts.modelId) {
      return fail(
        res,
        404,
        "The model '" + parsed.model + "' does not exist or is not available through this bridge (only '" +
          opts.modelId + "')",
        'model_not_found',
        'invalid_request_error',
        'model'
      );
    }

    const id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex');
    const created = Math.floor(Date.now() / 1000);
    const job = {
      id: 'req_' + crypto.randomBytes(8).toString('hex'),
      prompt: parsed.prompt,
      model: parsed.model,
      toolsNormalized: parsed.tools,
      toolsSignature: parsed.toolsSignature,
      systemSignature: parsed.systemSignature,
      holdForValidation: !!(parsed.tools.length || parsed.responseFormat),
      stream: parsed.stream,
      streamed: false,
      deltas: [],
      bytes: 0,
      createdAt: Date.now(),
      // Holds back a delta tail that could still turn out to be an image token.
      scrub: createPlaceholderScrubber(),
      // Loopback base the client itself reached us on, so a generated image URL
      // works for that client (and under a dynamic port).
      base: 'http://' + (req.headers.host || opts.host + ':' + opts.port),
      // Images are fetched by an <img> tag, which cannot send an Authorization header, so
      // the token travels in the query — and only when the user turned auth on.
      imageQuery: opts.authToken ? '?token=' + encodeURIComponent(opts.authToken) : ''
    };

    let clientGone = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true;
        cancel(job);
      }
    });

    if (parsed.stream) {
      // Clients (and OpenAI's own SDKs) expect the first chunk to announce the
      // role, and to arrive before any content. Emitted lazily so a turn that
      // never starts still produces a well-formed stream.
      job.emitRole = () => {
        if (clientGone || job.roleSent) return;
        job.roleSent = true;
        res.write(chunk(id, created, parsed.model, { role: 'assistant', content: '' }, null));
      };
      job.write = (j, text) => {
        if (clientGone) return;
        job.emitRole();
        if (text) job.streamed = true;
        res.write(chunk(id, created, parsed.model, { content: text }, null));
      };
      job.onStarted = () => job.emitRole();
    }

    job.resolve = (outcome) => {
      if (clientGone) return;
      if (outcome.error) return finishWithError(res, parsed, id, created, outcome.error);
      const text = outcome.text;
      if (parsed.stream) {
        if (job.holdForValidation) {
          let toolCall;
          try {
            toolCall = parseToolResponse(text, parsed.tools, parsed.toolChoice);
          } catch (e) {
            return finishWithError(res, parsed, id, created, e);
          }
          if (toolCall) {
            job.emitRole();
            res.write(
              chunk(
                id,
                created,
                parsed.model,
                { tool_calls: [{ index: 0, id: toolCall.id, type: 'function', function: toolCall.function }] },
                null
              )
            );
            res.write(chunk(id, created, parsed.model, {}, 'tool_calls'));
          } else {
            let finalText = text;
            if (parsed.responseFormat) {
              try {
                finalText = validateStructuredOutput(text, parsed.responseFormat);
              } catch (e) {
                return finishWithError(res, parsed, id, created, e);
              }
            }
            // outcome.text already has image merging/stripping applied by deliver('done').
            if (finalText) job.write(job, finalText);
            res.write(chunk(id, created, parsed.model, {}, 'stop'));
          }
        } else {
          // Release whatever the scrubber withheld, then announce the image. A delta
          // already on the wire cannot be rewritten, so the image arrives as one last
          // content chunk instead of replacing the token in place.
          const tail = job.scrub.flush();
          if (!job.streamed && !tail) {
            // Weak attribution ('late') or a done frame without prior deltas: deliver
            // outcome.text (already image-merged/stripped) instead of dropping the reply.
            if (text) job.write(job, text);
          } else {
            if (tail) job.write(job, tail);
            if (outcome.meta && outcome.meta.image) job.write(job, '\n\n' + imageMarkdown(outcome.meta.image.url));
          }
          res.write(chunk(id, created, parsed.model, {}, 'stop'));
        }
        if (parsed.includeUsage) {
          // OpenAI's shape: a final chunk with an empty choices array and the usage.
          res.write(
            'data: ' +
              JSON.stringify({
                id,
                object: 'chat.completion.chunk',
                created,
                model: parsed.model,
                choices: [],
                usage: {
                  prompt_tokens: estimateTokens(parsed.prompt),
                  completion_tokens: estimateTokens(text),
                  total_tokens: estimateTokens(parsed.prompt) + estimateTokens(text)
                }
              }) +
              '\n\n'
          );
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      let toolCall;
      try {
        toolCall = parseToolResponse(text, parsed.tools || [], parsed.toolChoice);
      } catch (e) {
        return finishWithError(res, parsed, id, created, e);
      }
      if (toolCall) {
        return writeJson(res, 200, {
          id,
          object: 'chat.completion',
          created,
          model: parsed.model,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: null, tool_calls: [toolCall] },
            finish_reason: 'tool_calls'
          }],
          usage: {
            prompt_tokens: estimateTokens(parsed.prompt),
            completion_tokens: estimateTokens(text),
            total_tokens: estimateTokens(parsed.prompt) + estimateTokens(text)
          },
          x_bridge: outcome.meta
        });
      }
      let finalText = text;
      if (parsed.responseFormat) {
        try {
          finalText = validateStructuredOutput(text, parsed.responseFormat);
        } catch (e) {
          return finishWithError(res, parsed, id, created, e);
        }
      }
      writeJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: parsed.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: finalText },
            finish_reason: 'stop'
          }
        ],
        usage: {
          prompt_tokens: estimateTokens(parsed.prompt),
          completion_tokens: estimateTokens(text),
          total_tokens: estimateTokens(parsed.prompt) + estimateTokens(text)
        },
        // Bridge metadata, outside the OpenAI schema: clients ignore unknown keys.
        x_bridge: outcome.meta
      });
    };

    // Decide admission first: after the SSE headers go out, only in-band errors
    // remain possible, so a 429/503 must be produced before them.
    const reserved = reserve();
    if (reserved) {
      return fail(
        res,
        reserved.status,
        reserved.message,
        reserved.code,
        reserved.status === 429 ? 'rate_limit_error' : 'api_error',
        null,
        reserved.retryAfter ? { 'Retry-After': String(reserved.retryAfter) } : undefined
      );
    }
    if (parsed.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      if (res.flushHeaders) res.flushHeaders();
    }
    enqueue(job);
  }

  function chunk(id, created, model, delta, finishReason) {
    return (
      'data: ' +
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason === undefined ? null : finishReason }]
      }) +
      '\n\n'
    );
  }

  function finishWithError(res, parsed, id, created, error) {
    if (parsed.stream) {
      // The 200 status is already on the wire; a mid-stream failure can only be
      // reported in-band. Clients that follow the OpenAI spec abort on this.
      res.write('data: ' + JSON.stringify({ error: { message: error.message, type: error.type || 'api_error', code: error.code, param: null } }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    fail(res, error.status || 502, error.message, error.code || 'upstream_error', error.type || 'api_error');
  }

  /* ------------------------------------------------------------- lifecycle */

  function listen() {
    return new Promise((resolve, reject) => {
      const onError = (e) => reject(e);
      server.once('error', onError);
      server.listen(opts.port, opts.host, () => {
        server.removeListener('error', onError);
        server.on('error', (e) => log('error', 'http server error: ' + e.message));
        const addr = server.address();
        resolve({ port: addr.port, url: 'http://' + opts.host + ':' + addr.port });
      });
    });
  }

  function close() {
    for (const job of state.queue.splice(0)) {
      job.finished = true;
      clearTimeout(job.timer);
    }
    if (state.inflight) {
      state.inflight.finished = true;
      clearTimeout(state.inflight.timer);
      state.inflight = null;
    }
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      if (server.closeAllConnections) server.closeAllConnections();
      server.close(() => resolve());
    });
  }

  return {
    listen,
    close,
    attach,
    detach,
    deliver,
    handle, // exported for tests that want to bypass the socket
    state,
    opts,
    models: listModels
  };
}

module.exports = { createServer, DEFAULTS, estimateTokens, contentToText, oaiError };
