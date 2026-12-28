#!/usr/bin/env node
/*
 * host.js — the process Chrome launches for the extension (native messaging).
 *
 * It owns exactly two things: the stdio framing on one side, the HTTP server on
 * the other. All request/queue/HTTP logic lives in server.js, which the tests drive
 * with a fake channel.
 *
 * Never write to stdout except native messages: stdout IS the protocol. Everything
 * else (diagnostics) goes to stderr, which appears in the browser's stderr and is
 * safe to log to — and, when possible, to a capped log file, because the browser's
 * stderr is invisible to anyone who did not launch the browser from a terminal.
 *
 * Environment (the host inherits the browser's environment, so these are set where the
 * browser itself is started):
 *   GEMINI_BRIDGE_PORT     loopback port (default 8765)
 *   GEMINI_BRIDGE_TOKEN    when set, every /v1 request must send `Authorization: Bearer`
 *   GEMINI_BRIDGE_LOG      log file path; '0'/'off' disables, empty means the default
 *                          (~/.cache/gemini-openai-bridge/host.log)
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServer } = require('./server.js');
const { encode, Decoder } = require('./native-messaging.js');

const LOG_MAX_BYTES = 1024 * 1024;
const LOG_OFF = ['0', 'off', 'false', 'no'];
const LOG_ON = ['', '1', 'on', 'true', 'yes'];

function defaultLogPath() {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'gemini-openai-bridge', 'host.log');
}

/**
 * A line sink behind a capped file. Never throws: a full disk, a removed directory or a
 * read-only home must not be able to take the bridge down with them.
 */
function createLogSink(file) {
  let fd = null;
  let writes = 0;
  return (line) => {
    try {
      if (fd === null) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fd = fs.openSync(file, 'a', 0o600);
      }
      fs.writeSync(fd, line);
      // Checked periodically rather than per line: stat() on every delta is waste.
      if (++writes % 256 === 0 && fs.statSync(file).size > LOG_MAX_BYTES) {
        fs.closeSync(fd);
        fd = null;
        fs.renameSync(file, file + '.1');
      }
    } catch (e) {
      fd = null;
    }
  };
}

/**
 * Diagnostics both ways: stderr (as Chrome sees it) and a log file, because the browser's
 * stderr is invisible to whoever did not launch it from a terminal. When "some answers
 * never arrive", a log that survives the session is the only honest way to debug it after
 * the fact. On by default, capped at 1 MiB with a single rotation, GEMINI_BRIDGE_LOG=0
 * turns it off.
 */
function makeLog() {
  const raw = process.env.GEMINI_BRIDGE_LOG;
  const value = raw === undefined ? '' : String(raw).trim();
  let sink = null;
  let target = null;
  if (LOG_OFF.indexOf(value.toLowerCase()) < 0) {
    target = LOG_ON.indexOf(value.toLowerCase()) >= 0 ? defaultLogPath() : value;
    sink = createLogSink(target);
  }
  const log = (...args) => {
    const line = new Date().toISOString() + ' [gemini-bridge-host] ' + args.join(' ') + '\n';
    try {
      process.stderr.write(line);
    } catch (e) {
      /* stderr closed: nothing useful to do */
    }
    if (sink) sink(line);
  };
  log.path = target;
  return log;
}

const log = makeLog();

function describe(msg) {
  let line = msg.type + (msg.requestId ? ' ' + msg.requestId : '');
  if (msg.type === 'error') line += ' ' + msg.code + ': ' + (msg.message || '');
  if (msg.type === 'done') line += ' len=' + String(msg.text || '').length + (msg.attribution ? ' attr=' + msg.attribution : '');
  if (msg.type === 'ready') line += ' loggedIn=' + !!msg.loggedIn;
  if (msg.type === 'hello') line += ' v' + (msg.version || '?') + ' stats=' + JSON.stringify(msg.stats || null);
  return line;
}

function writeMessage(message) {
  return new Promise((resolve) => {
    process.stdout.write(encode(message), () => resolve());
  });
}

async function main() {
  const authToken = process.env.GEMINI_BRIDGE_TOKEN || null;
  const server = createServer({
    port: Number(process.env.GEMINI_BRIDGE_PORT || 0) || 8765,
    version: require('../package.json').version,
    imageDir: process.env.GEMINI_BRIDGE_IMAGE_DIR || null,
    allowedExtensionId: process.env.GEMINI_BRIDGE_EXTENSION_ID || null,
    authToken,
    log: (level, message) => log(level + ': ' + message)
  });

  server.attach({
    send: (message) => {
      log('-> ' + message.type + (message.requestId ? ' ' + message.requestId : ''));
      writeMessage(message).catch((e) => log('failed to write to the extension: ' + e.message));
    }
  });

  try {
    const info = await server.listen();
    log('http server listening on ' + info.url);
  } catch (e) {
    log('cannot bind the local port: ' + e.message);
    process.exit(2);
  }

  const decoder = new Decoder();
  process.stdin.on('data', (chunk) => {
    let messages;
    try {
      messages = decoder.push(chunk);
    } catch (e) {
      log('bad native message from the extension: ' + e.message);
      shutdown(1);
      return;
    }
    for (const msg of messages) {
      // Trace the control plane only: a delta per streamed token would drown the
      // log and hide the one line that matters when something goes wrong.
      if (msg && msg.type !== 'delta') log('<- ' + describe(msg));
      server.deliver(msg);
    }
  });

  process.stdin.on('end', () => {
    log('extension closed the pipe, shutting down');
    shutdown(0);
  });
  process.stdin.on('error', (e) => {
    log('stdin error: ' + e.message);
    shutdown(1);
  });

  process.on('uncaughtException', (e) => {
    log('uncaught exception: ' + (e && e.stack ? e.stack : e));
    shutdown(1);
  });
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));

  let closing = false;
  function shutdown(code) {
    if (closing) return;
    closing = true;
    server
      .close()
      .catch(() => {})
      .then(() => process.exit(code));
    // Do not hang forever on a stuck socket.
    setTimeout(() => process.exit(code), 2000).unref();
  }
}

main().catch((e) => {
  log('fatal: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
