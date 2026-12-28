/*
 * native-messaging.js — the stdio framing Chrome's native messaging uses:
 * a 4-byte little-endian length followed by a UTF-8 JSON payload.
 *
 * Kept separate from host.js so the decoder is unit-testable without spawning a
 * browser: partial reads and several messages in one chunk are the two cases that
 * break naive implementations.
 */
'use strict';

function encode(message) {
  const json = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(json.length, 0);
  return Buffer.concat([head, json]);
}

/**
 * Incremental decoder: feed it whatever stdin gave you, get back whole messages.
 * Returns { messages, rest } where rest is the partial tail to prepend next time.
 */
class Decoder {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const messages = [];
    let pos = 0;
    while (this.buf.length - pos >= 4) {
      const len = this.buf.readUInt32LE(pos);
      if (len === 0 || len > 64 * 1024 * 1024) throw new Error('implausible native message length: ' + len);
      if (this.buf.length - pos - 4 < len) break;
      const json = this.buf.toString('utf8', pos + 4, pos + 4 + len);
      messages.push(JSON.parse(json));
      pos += 4 + len;
    }
    this.buf = pos ? this.buf.subarray(pos) : this.buf;
    return messages;
  }
}

module.exports = { encode, Decoder };
