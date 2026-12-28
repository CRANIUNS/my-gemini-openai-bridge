#!/usr/bin/env node
/*
 * doctor.js — diagnostic CLI for Chromium MV3 + Native Messaging bridges.
 * Zero external dependencies (Node >= 18.17).
 *
 * Usage:
 *   node doctor.js [--host com.vibe.gemini_bridge] [--extension-dir ./extension]
 *                  [--port 8765] [--check-health] [--json] [--help]
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const BROWSER_ROOTS = [
  { key: 'chromium', dir: '.config/chromium' },
  { key: 'ungoogled-chromium-flatpak', dir: '.var/app/io.github.ungoogled_software.ungoogled_chromium/config/chromium' },
  { key: 'google-chrome', dir: '.config/google-chrome' },
  { key: 'brave', dir: '.config/BraveSoftware/Brave-Browser' },
  { key: 'microsoft-edge', dir: '.config/microsoft-edge' }
];

function parseArgs(argv) {
  const out = {
    host: 'com.vibe.gemini_bridge',
    extensionDir: path.resolve(process.cwd(), 'extension'),
    port: 8765,
    checkHealth: false,
    json: false,
    help: false
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--check-health') out.checkHealth = true;
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
    else if (a.startsWith('--host=')) out.host = a.slice(7);
    else if (a === '--extension-dir' && argv[i + 1]) out.extensionDir = path.resolve(argv[++i]);
    else if (a.startsWith('--extension-dir=')) out.extensionDir = path.resolve(a.slice(16));
    else if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]) || 8765;
    else if (a.startsWith('--port=')) out.port = Number(a.slice(7)) || 8765;
    else throw new Error('unknown argument: ' + a);
  }
  return out;
}

function idForPath(dir) {
  const hash = crypto.createHash('sha256').update(path.resolve(dir)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

function fetchHealth(port) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/health', timeout: 3000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch (e) {
          reject(new Error('invalid JSON from /health'));
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    console.log('Usage: node doctor.js [--host NAME] [--extension-dir DIR] [--port PORT] [--check-health] [--json]');
    return;
  }

  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // Environment checks (AppImage & proxy traps)
  const ldVars = ['LD_LIBRARY_PATH', 'LD_PRELOAD'].filter((k) => process.env[k]);
  if (ldVars.length) {
    add('env:libraries', 'warn', ldVars.join(', ') + ' set — wrap Node/git/curl with env -u LD_LIBRARY_PATH -u LD_PRELOAD');
  } else {
    add('env:libraries', 'ok', 'no LD_LIBRARY_PATH/LD_PRELOAD overrides');
  }

  const proxyVars = ['ALL_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'http_proxy', 'https_proxy'].filter((k) => process.env[k]);
  const noProxy = (process.env.NO_PROXY || process.env.no_proxy || '').toLowerCase();
  if (proxyVars.length && !(noProxy.includes('127.0.0.1') && noProxy.includes('localhost'))) {
    add('env:proxy', 'warn', 'proxy set (' + proxyVars.join(', ') + ') without NO_PROXY=127.0.0.1,localhost');
  } else {
    add('env:proxy', 'ok', proxyVars.length ? 'loopback excluded in NO_PROXY' : 'no global proxy detected');
  }

  // Extension manifest & ID
  const manifestFile = path.join(args.extensionDir, 'manifest.json');
  let extId = null;
  if (fs.existsSync(manifestFile)) {
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    extId = idForPath(args.extensionDir);
    add('extension:manifest', 'ok', 'v' + (manifest.version || '?') + ' derivedId=' + extId);
  } else {
    add('extension:manifest', 'error', 'manifest.json not found in ' + args.extensionDir);
  }

  // NativeMessagingHosts manifests
  let foundManifest = 0;
  for (const b of BROWSER_ROOTS) {
    const root = path.join(os.homedir(), b.dir);
    if (!fs.existsSync(root)) continue;
    const file = path.join(root, 'NativeMessagingHosts', args.host + '.json');
    if (!fs.existsSync(file)) {
      add('manifest:' + b.key, 'warn', 'missing ' + file);
      continue;
    }
    foundManifest++;
    try {
      const body = JSON.parse(fs.readFileSync(file, 'utf8'));
      const originOk = !extId || (Array.isArray(body.allowed_origins) && body.allowed_origins.includes('chrome-extension://' + extId + '/'));
      const launcherOk = body.path && fs.existsSync(body.path);
      let execOk = false;
      if (launcherOk) {
        try {
          fs.accessSync(body.path, fs.constants.X_OK);
          execOk = true;
        } catch (e) {
          execOk = false;
        }
      }
      if (!originOk) add('manifest:' + b.key, 'error', 'allowed_origins mismatch for ' + extId);
      else if (!launcherOk || !execOk) add('manifest:' + b.key, 'error', 'launcher missing or not executable: ' + body.path);
      else add('manifest:' + b.key, 'ok', file);
    } catch (e) {
      add('manifest:' + b.key, 'error', 'unreadable manifest: ' + e.message);
    }
  }
  if (!foundManifest) {
    add('manifests:summary', 'warn', 'no NativeMessagingHosts manifest found (expected if running inside a restricted sandbox)');
  }

  if (args.checkHealth) {
    try {
      const h = await fetchHealth(args.port);
      const b = h.body || {};
      const drops = b.drops || {};
      const extDrops = drops.extension || {};
      const status = h.status === 200 && b.ok ? 'ok' : 'error';
      add(
        'health:http',
        status,
        'status=' + h.status + ' version=' + (b.version || '?') + ' connected=' + (b.extension && b.extension.connected) +
          ' loggedIn=' + (b.extension && b.extension.loggedIn) + ' unsolicited=' + (extDrops.unsolicitedTurns || 0) +
          ' timedOut=' + (drops.timedOutTurns || 0)
      );
    } catch (e) {
      add('health:http', 'error', '127.0.0.1:' + args.port + '/health unreachable (' + e.message + ')');
    }
  }

  const hasError = checks.some((c) => c.status === 'error');
  if (args.json) {
    console.log(JSON.stringify({ ok: !hasError, host: args.host, extensionDir: args.extensionDir, checks }, null, 2));
  } else {
    for (const c of checks) {
      console.log(c.status.toUpperCase().padEnd(5) + '  ' + c.name + '  — ' + c.detail);
    }
  }
  process.exit(hasError ? 1 : 0);
}

main().catch((e) => {
  console.error('ERROR: ' + (e && e.message ? e.message : e));
  process.exit(2);
});
