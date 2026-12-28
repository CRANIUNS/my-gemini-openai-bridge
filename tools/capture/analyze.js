#!/usr/bin/env node
/*
 * analyze.js — read a capture dump (from tools/capture/cdp.js dump) and say what
 * the Gemini web channel actually did: which requests carried a turn, how the
 * stream was framed, and what the wire decoder makes of each frame.
 *
 * Written because "the bridge got nothing" and "the app sent nothing" look
 * identical from the API side; this is the tool that tells them apart.
 *
 * Usage: node tools/capture/analyze.js /tmp/cap.json [--raw]
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const wire = require(path.join(__dirname, '..', '..', 'extension', 'lib', 'gemini-wire.js'));

const file = process.argv[2];
const raw = process.argv.includes('--raw');
if (!file) {
  console.error('usage: node tools/capture/analyze.js <dump.json> [--raw]');
  process.exit(2);
}

const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
const reqs = dump.reqs || dump;
if (!Array.isArray(reqs)) {
  console.error('unexpected dump shape: expected { reqs: [...] } or an array');
  process.exit(2);
}

let turns = 0;
for (const req of reqs) {
  const url = String(req.url || '');
  if (!/processSession/.test(url)) continue;
  const chunks = (req.chunks || []).map((c) => (typeof c === 'string' ? c : (c && (c.d || c.text)) || '')).join('');
  const body = String(req.body || '');
  const kind = /RID=rpc|TYPE=xmlhttp/.test(url) ? 'STREAM' : 'POST  ';
  console.log(
    kind +
      ' ' +
      String(req.method || '?').padEnd(4) +
      ' status=' +
      (req.status === undefined ? '?' : req.status) +
      ' bytes=' +
      chunks.length +
      ' frames=' +
      wire.parseFrames(chunks).frames.length +
      '  ' +
      url.replace(/^https:\/\/[^/]+/, '')
  );
  if (body) {
    // Keep the values URL-encoded: extractUserOp decodes them itself.
    const ops = [...body.matchAll(/req\d+___data__=([^&]*)/g)].map((m) => m[1]);
    ops.forEach((op, i) => {
      const user = wire.extractUserOp(op);
      console.log('        op' + i + ' len=' + op.length + (user.text ? '  user=' + JSON.stringify(user.text) : ''));
    });
  }

  const parsed = wire.parseFrames(chunks);
  if (parsed.rest) console.log('        partial tail left: ' + parsed.rest.length + ' bytes');
  for (const frame of parsed.frames) {
    const turn = wire.extractTurn(frame.blob);
    if (!turn) {
      console.log('        seq=' + frame.seq + ' (not a turn blob, ' + frame.blob.length + ' b64 chars)');
      continue;
    }
    turns++;
    const flags = [];
    if (turn.flag !== null) flags.push('flag=' + turn.flag);
    if (turn.candidateState !== null) flags.push('state=' + turn.candidateState);
    if (turn.convId) flags.push('conv=' + turn.convId);
    if (turn.candidateId) flags.push('cand=' + turn.candidateId);
    console.log(
      '        seq=' +
        frame.seq +
        ' ' +
        flags.join(' ') +
        ' final=' +
        wire.isFinal(turn) +
        ' text=' +
        JSON.stringify(turn.text)
    );
    if (raw) console.log('          blob: ' + frame.blob.slice(0, 240) + '…');
  }
}
console.log('\nturn blobs decoded: ' + turns);
