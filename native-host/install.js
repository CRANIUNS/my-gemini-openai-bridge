#!/usr/bin/env node
/*
 * install.js — registers the native messaging host with the browsers on this machine.
 *
 * The hard part is the extension ID. An unpacked extension's ID is not something
 * you can read from a manifest: Chrome derives it from the absolute path of the
 * extension directory. Two ways to get it, and this script uses both:
 *
 *   1. Chrome's own derivation (sha256 of the absolute path, first 16 bytes mapped
 *      nibble-by-nibble to 'a'..'p') — computable before the browser ever starts;
 *   2. the authoritative value recorded in the profile's Preferences file
 *      (extensions.settings[...].path), used when available and reported if it
 *      disagrees with (1), which is a real bug signal.
 *
 * `allowed_origins` must contain the exact extension origin, so getting this wrong
 * is the difference between "connectNative works" and a silent disconnect.
 *
 * Usage:
 *   node native-host/install.js                       # every browser profile dir found
 *   node native-host/install.js --user-data-dir=DIR   # a browser started with --user-data-dir
 *                                                     # (its manifests live in DIR/NativeMessagingHosts)
 *   node native-host/install.js --json --dry-run      # report only: writes nothing
 *   node native-host/install.js --uninstall
 *
 * `--print` is accepted as an alias of `--dry-run` because the docs described it as
 * "report only" long before the flag did anything at all.
 *
 * Optional host settings are read by the generated launcher from
 * `$XDG_CONFIG_HOME/gemini-openai-bridge/env` (default `~/.config/...`) — see
 * envFilePath(). That file is the supported way to set GEMINI_BRIDGE_TOKEN, since
 * the launcher itself is regenerated on every install and the browser starts the
 * host from its own environment.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const HOST_NAME = 'com.vibe.gemini_bridge';
const ROOT = path.resolve(__dirname, '..');

const BROWSERS = [
  { key: 'chromium', label: 'Chromium', config: '.config/chromium' },
  {
    key: 'ungoogled-chromium-flatpak',
    label: 'Ungoogled Chromium (Flatpak)',
    config: '.var/app/io.github.ungoogled_software.ungoogled_chromium/config/chromium'
  },
  { key: 'google-chrome', label: 'Google Chrome', config: '.config/google-chrome' },
  { key: 'brave', label: 'Brave', config: '.config/BraveSoftware/Brave-Browser' },
  { key: 'microsoft-edge', label: 'Edge', config: '.config/microsoft-edge' }
];

function parseArgs(argv) {
  const out = {
    extensionDir: path.join(ROOT, 'extension'),
    browsers: null,
    userDataDir: process.env.GEMINI_BRIDGE_USER_DATA_DIR || null,
    print: false,
    dryRun: false,
    uninstall: false,
    json: false
  };
  for (const arg of argv.slice(2)) {
    if (arg === '--print') out.print = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--uninstall') out.uninstall = true;
    else if (arg === '--json') out.json = true;
    else if (arg.startsWith('--extension-dir=')) out.extensionDir = path.resolve(arg.split('=')[1]);
    else if (arg.startsWith('--user-data-dir=')) out.userDataDir = path.resolve(arg.split('=')[1].replace(/^~(?=\/|$)/, os.homedir()));
    else if (arg.startsWith('--browser=')) out.browsers = arg.split('=')[1].split(',').filter(Boolean);
    else if (arg.startsWith('--profile=')) out.profile = arg.split('=')[1];
    else throw new Error('unknown argument: ' + arg);
  }
  if (out.print) out.dryRun = true;
  return out;
}

/** Chrome's GenerateIdForPath for a loaded extension: sha256(path) -> a..p nibbles. */
function idForPath(dir) {
  const hash = crypto.createHash('sha256').update(path.resolve(dir)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

function profileDirs(browserConfigDir, only) {
  if (only) return [path.join(browserConfigDir, only)];
  let entries = [];
  try {
    entries = fs.readdirSync(browserConfigDir, { withFileTypes: true });
  } catch (e) {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && (e.name === 'Default' || /^Profile \d+$/.test(e.name)))
    .map((e) => path.join(browserConfigDir, e.name));
}

/** The ID Chrome actually recorded for our extension dir, if this profile has it. */
function idFromProfile(profileDir, extensionDir) {
  const wanted = path.resolve(extensionDir);
  for (const name of ['Preferences', 'Secure Preferences']) {
    const file = path.join(profileDir, name);
    let json;
    try {
      json = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      continue;
    }
    const settings = json.extensions && json.extensions.settings;
    if (!settings) continue;
    for (const [id, value] of Object.entries(settings)) {
      if (!value || typeof value.path !== 'string') continue;
      if (path.resolve(value.path) !== wanted) continue;
      return { id, file, state: value.state };
    }
  }
  return null;
}

function launcherPath() {
  return path.join(__dirname, 'run-host.sh');
}

/**
 * Optional settings for the host (GEMINI_BRIDGE_TOKEN, GEMINI_BRIDGE_PORT,
 * GEMINI_BRIDGE_LOG) live in a file install.js never writes, because the launcher
 * itself is regenerated on every install. The launcher only `exec`s node, so the
 * file must export its variables — `set -a` makes plain assignments work too,
 * which is one less footgun for the person editing it.
 */
function envFilePath() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'gemini-openai-bridge', 'env');
}

function writeLauncher(extensionId) {
  const nodeBin = process.execPath;
  const script = [
    '#!/bin/sh',
    '# Generated by native-host/install.js — Chrome runs this to start the bridge host.',
    '# 1. stdout is the native messaging channel: never echo anything here, and do not',
    '#    let a sourced file print either.',
    '# 2. Clear the library path first: when a browser is started from inside a',
    '#    bundled runtime (e.g. an AppImage), LD_LIBRARY_PATH points at libraries',
    '#    that make an unrelated system node crash on startup.',
    'unset LD_LIBRARY_PATH LD_PRELOAD',
    '# 3. Optional settings (GEMINI_BRIDGE_TOKEN, GEMINI_BRIDGE_PORT, GEMINI_BRIDGE_LOG,',
    '#    GEMINI_BRIDGE_IMAGE_DIR) come from a file this script does not own, so re-running',
    '#    install.js keeps them. GEMINI_BRIDGE_EXTENSION_ID defaults to the installed ID.',
    'export GEMINI_BRIDGE_EXTENSION_ID=' + JSON.stringify(extensionId),
    'set -a',
    ': "${XDG_CONFIG_HOME:=$HOME/.config}"',
    '[ -r "$XDG_CONFIG_HOME/gemini-openai-bridge/env" ] && . "$XDG_CONFIG_HOME/gemini-openai-bridge/env"',
    'set +a',
    'exec ' + JSON.stringify(nodeBin) + ' ' + JSON.stringify(path.join(__dirname, 'host.js')) + ' "$@"',
    ''
  ].join('\n');
  fs.writeFileSync(launcherPath(), script, { mode: 0o755 });
  fs.chmodSync(launcherPath(), 0o755);
  return launcherPath();
}

function manifestBody(extensionId) {
  return {
    name: HOST_NAME,
    description: 'Local HTTP bridge exposing a Gemini web session as an OpenAI-compatible API',
    path: launcherPath(),
    type: 'stdio',
    allowed_origins: ['chrome-extension://' + extensionId + '/']
  };
}

/**
 * Chromium's user-level native messaging directory is `<user data dir>/NativeMessagingHosts`.
 * For the default profile that is ~/.config/chromium, but a browser started with
 * --user-data-dir (capture/dev profiles) looks inside that directory instead, so the
 * manifest has to go there — one manifest per user data dir, not per profile.
 */
function nativeMessagingDir(root) {
  return path.join(root, 'NativeMessagingHosts');
}

function manifestPath(root) {
  return path.join(nativeMessagingDir(root), HOST_NAME + '.json');
}

function resolveRoots(args) {
  if (args.userDataDir) {
    if (!fs.existsSync(args.userDataDir)) throw new Error('user data dir does not exist: ' + args.userDataDir);
    return [{ key: 'user-data-dir', dir: args.userDataDir }];
  }
  return BROWSERS.filter((b) => !args.browsers || args.browsers.includes(b.key))
    .map((b) => ({ key: b.key, dir: path.join(os.homedir(), b.config) }))
    .filter((r) => fs.existsSync(r.dir));
}

function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(path.join(args.extensionDir, 'manifest.json'))) {
    throw new Error('no manifest.json in ' + args.extensionDir + ' (pass --extension-dir=...)');
  }

  const computed = idForPath(args.extensionDir);
  const roots = resolveRoots(args);
  if (!roots.length) throw new Error('no browser profile directory found (tried ' + BROWSERS.map((b) => b.config).join(', ') + ')');

  const report = {
    host: HOST_NAME,
    dryRun: args.dryRun,
    extensionDir: args.extensionDir,
    computedId: computed,
    observedId: null,
    verified: null,
    roots: roots.map((r) => r.dir),
    installed: []
  };

  for (const root of roots) {
    root.profiles = profileDirs(root.dir, args.profile).filter((p) => fs.existsSync(p));
    for (const profile of root.profiles) {
      const observed = idFromProfile(profile, args.extensionDir);
      if (!observed) continue;
      report.observedId = observed.id;
      report.observedIn = observed.file;
      report.verified = observed.id === computed;
    }
  }

  if (report.observedId && !report.verified) {
    console.warn(
      '[install] warning: the ID in the profile (' +
        report.observedId +
        ') differs from the one derived from the path (' +
        computed +
        '). Using the profile value.'
    );
  }
  const extensionId = report.observedId || computed;

  if (args.uninstall) {
    for (const root of roots) {
      const file = manifestPath(root.dir);
      if (!fs.existsSync(file)) continue;
      if (!args.dryRun) fs.unlinkSync(file);
      report.installed.push({ browser: root.key, dir: root.dir, file, removed: true });
    }
  } else {
    report.launcher = args.dryRun ? launcherPath() : writeLauncher(extensionId);
    const body = manifestBody(extensionId);
    for (const root of roots) {
      const file = manifestPath(root.dir);
      if (!args.dryRun) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(body, null, 2) + '\n');
      }
      report.installed.push({ browser: root.key, dir: root.dir, file, manifest: body });
    }
  }
  // Reported even in a dry run: this is where the optional host settings go, and
  // nothing in the install needs to be redone after editing it.
  report.envFile = envFilePath();

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (args.dryRun) console.log('dry run:          nothing written — this is a report');
  console.log('native host:      ' + HOST_NAME);
  console.log('extension dir:    ' + args.extensionDir);
  console.log('extension id:     ' + extensionId + (report.observedId ? '  (from the profile)' : '  (derived from the path)'));
  if (report.observedId) {
    console.log('id check:         ' + (report.verified ? 'path derivation matches the profile' : 'MISMATCH — see warning'));
  }
  if (report.launcher) console.log('launcher:         ' + report.launcher);
  console.log('settings file:    ' + report.envFile + '  (optional, never written by this script)');
  for (const item of report.installed) {
    const verb = item.removed
      ? (args.dryRun ? 'would remove ' : 'removed      ')
      : (args.dryRun ? 'would write  ' : 'wrote        ');
    console.log(verb + item.file);
  }
  if (!report.installed.length) console.log('no matching profiles found');
  if (report.installed.length && !report.observedId) {
    console.log('');
    console.log('The extension is not registered in any profile yet, so the ID above is the one');
    console.log('Chromium WILL assign to ' + args.extensionDir + '. Load it once');
    console.log('(chrome://extensions -> Load unpacked) and rerun this script to confirm.');
  }
}

try {
  main();
} catch (e) {
  console.error('[install] ' + (e && e.message ? e.message : e));
  process.exit(1);
}
