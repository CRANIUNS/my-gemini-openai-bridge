/*
 * gemini-wire — decoder for Gemini web's Punctual ("processSession") channel.
 *
 * Everything here is derived from a real capture of the Gemini web app:
 *   - the stream framing is `<len>\n<payload><LF>`, where <len> counts the payload
 *     INCLUDING its trailing LF (see tests/fixtures/processSession-stream.txt);
 *   - each payload is a JSON array `[[<seq>,["<base64 protobuf>"]]]`;
 *   - the assistant text lives at protobuf path 2.7.1.4.4.5.2.1 of a frame blob.
 *
 * Loaded both as a browser content script (defines self.GeminiWire) and as a
 * CommonJS module from the tests, so the decoder has exactly one implementation.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GeminiWire = factory();
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var B64REV = (function () {
    var m = {};
    for (var i = 0; i < B64.length; i++) m[B64[i]] = i;
    return m;
  })();
  var utf8 = new TextDecoder('utf-8', { fatal: true });

  function toBytes(b64) {
    var clean = String(b64).replace(/[^A-Za-z0-9+/=]/g, '');
    var out = [];
    for (var i = 0; i < clean.length; i += 4) {
      var c0 = B64REV[clean[i]];
      var c1 = B64REV[clean[i + 1]];
      var c2 = clean[i + 2] === '=' ? -1 : B64REV[clean[i + 2]];
      var c3 = clean[i + 3] === '=' ? -1 : B64REV[clean[i + 3]];
      if (c0 === undefined || c1 === undefined) break;
      out.push((c0 << 2) | (c1 >> 4));
      if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >> 2));
      if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
    }
    return new Uint8Array(out);
  }

  function readVarint(buf, pos) {
    var shift = 0, value = 0, byte;
    do {
      if (pos >= buf.length) throw new Error('varint truncated');
      byte = buf[pos++];
      value += (byte & 0x7f) * Math.pow(2, shift);
      shift += 7;
      if (shift > 63) throw new Error('varint too long');
    } while (byte & 0x80);
    return { value: value, pos: pos };
  }

  /**
   * Decode one protobuf message into {no, bytes} / {no, value} entries.
   * Tolerant by design: frames from a live channel are not guaranteed to be
   * protobuf (seq=1 carries an opaque marker), and a decoder that throws on
   * unexpected bytes takes the whole pipeline down with it. Unknown wire types
   * and truncated fields simply end the message.
   */
  function fields(buf) {
    var out = [], pos = 0;
    if (!buf) return out; // a missing child is an empty message, never a crash
    while (pos < buf.length) {
      var key;
      try { key = readVarint(buf, pos); } catch (e) { break; }
      pos = key.pos;
      var no = Math.floor(key.value / 8);
      var wire = key.value % 8;
      if (wire === 0) {
        var v;
        try { v = readVarint(buf, pos); } catch (e) { break; }
        pos = v.pos;
        out.push({ no: no, wire: 0, value: v.value });
      } else if (wire === 2) {
        var len;
        try { len = readVarint(buf, pos); } catch (e) { break; }
        pos = len.pos;
        if (pos + len.value > buf.length) break;
        out.push({ no: no, wire: 2, bytes: buf.subarray(pos, pos + len.value) });
        pos += len.value;
      } else if (wire === 5) {
        if (pos + 4 > buf.length) break;
        pos += 4;
      } else if (wire === 1) {
        if (pos + 8 > buf.length) break;
        pos += 8;
      } else {
        break;
      }
    }
    return out;
  }

  function child(buf, no) {
    var all = fields(buf);
    for (var i = 0; i < all.length; i++) if (all[i].no === no && all[i].wire === 2) return all[i].bytes;
    return null;
  }

  function numbers(buf, no) {
    var all = fields(buf), out = [];
    for (var i = 0; i < all.length; i++) if (all[i].no === no && all[i].wire === 0) out.push(all[i].value);
    return out;
  }

  function asText(bytes) {
    if (!bytes) return null;
    try { return utf8.decode(bytes); } catch (e) { return null; }
  }

  /**
   * Read frames from an accumulating text buffer.
   * Returns the complete frames plus the unconsumed tail (a partial frame).
   */
  function parseFrames(text, from) {
    var frames = [], pos = from || 0;
    while (pos < text.length) {
      var nl = text.indexOf('\n', pos);
      if (nl < 0) break;
      var head = text.slice(pos, nl);
      if (!/^\d+$/.test(head)) throw new Error('bad frame header: ' + JSON.stringify(head.slice(0, 40)));
      var len = parseInt(head, 10);
      if (text.length < nl + 1 + len) break;
      var payload = text.substr(nl + 1, len);
      pos = nl + 1 + len;
      if (payload.charCodeAt(payload.length - 1) === 10) payload = payload.slice(0, -1);
      var entries = JSON.parse(payload);
      for (var i = 0; i < entries.length; i++) {
        var seq = entries[i][0];
        var blobs = entries[i][1] || [];
        for (var j = 0; j < blobs.length; j++) frames.push({ seq: seq, blob: blobs[j] });
      }
    }
    return { frames: frames, rest: text.slice(pos), consumido: pos };
  }

  /**
   * Decode one stream blob into the parts the bridge needs.
   * Paths (verified against the live capture):
   *   2.1                        frame sequence number
   *   2.7.1.1                    turn flag (1 == final)
   *   2.7.1.2.1                  response id  r_...
   *   2.7.1.4.4.2.1 / .4.4.2.2   conversation id c_... / response id r_...
   *   2.7.1.4.4.5.1              candidate id rc_...
   *   2.7.1.4.4.5.2.1            assistant text (may be empty)
   *   2.7.1.4.4.5.9.1            candidate state (>=2 == final)
   */
  function extractTurn(b64) {
    var raw, p2;
    try { raw = toBytes(b64); p2 = child(raw, 2); } catch (e) { return null; }
    if (!p2) return null;
    var seq = numbers(p2, 1)[0];
    var p71 = child(child(p2, 7), 1);
    var result = { seq: seq === undefined ? null : seq, flag: null, responseId: null, convId: null, candidateId: null, text: null, candidateState: null };
    if (!p71) return result;
    var flag = numbers(p71, 1)[0];
    if (flag !== undefined) result.flag = flag;
    var from63 = child(p71, 2);
    if (from63) result.responseId = asText(child(from63, 1));
    var external = child(child(p71, 4), 4);
    if (external) {
      var ids = child(external, 2);
      if (ids) {
        result.convId = asText(child(ids, 1));
        var rid = asText(child(ids, 2));
        if (rid) result.responseId = rid;
      }
      var cand = child(external, 5);
      if (cand) {
        result.candidateId = asText(child(cand, 1));
        result.text = asText(child(child(cand, 2), 1));
        var st = numbers(child(cand, 9), 1)[0];
        if (st !== undefined) result.candidateState = st;
      }
    }
    return result;
  }

  /** User text out of a Punctual write op (`reqK___data__`): path 2.9.1. */
  function extractUserOp(b64) {
    var raw, op;
    try { raw = toBytes(decodeURIComponent(b64)); op = child(raw, 2); } catch (e) { return { text: null }; }
    if (!op) return { text: null };
    return { text: asText(child(child(op, 9), 1)) };
  }

  /** Compare text the way the user sees it: NBSP and runs of whitespace are one space. */
  function normText(text) {
    return String(text == null ? '' : text)
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * The draft the app embeds in its *context* op, which is a second, independent
   * carrier of "what is being sent". Measured shape of `req0___data__` in
   * tests/fixtures/op-batch.txt: payload 1 is the op, `.8.5.1.1` inside it is the
   * message being sent, and its text sits at `.1`. The op index is not fixed, so
   * every wire-2 field of the payload is tried — `req1___data__` has the op at 2.
   */
  function extractContextDraft(b64) {
    var raw;
    try { raw = toBytes(decodeURIComponent(b64)); } catch (e) { return null; }
    var tops = fields(raw);
    for (var i = 0; i < tops.length; i++) {
      if (tops[i].wire !== 2) continue;
      // 1 -> 8.5.1 = the message being sent, then .1 = its own text op, then .1 = text.
      var draft = asText(child(child(child(child(child(tops[i].bytes, 8), 5), 1), 1), 1));
      if (draft) return draft;
    }
    return null;
  }

  var PAYLOAD_RE = /req\d+___data__=([^&]*)/g;

  /** Longest prompt we still trust to a substring search: shorter ones collide. */
  var LITERAL_MIN_LEN = 12;

  /**
   * Is our own text in this outgoing body?
   *
   * This is the only signal that tells a turn the bridge started from a turn the user
   * typed by hand, so it has to be right in both directions: a false "not ours"
   * throws away a real answer (the failure this code exists to prevent), and a false
   * "ours" hands the client somebody else's answer. Evidence order:
   *
   *   1. the prompt's own op (`2.9.1`)            — measured, most common;
   *   2. the draft inside the context op           — measured, the app uses it whenever
   *                                                  the send carries context, and the
   *                                                  op index varies (1 for req0, 2 for req1);
   *   3. the literal prompt in the decoded body    — last resort, only when the body
   *                                                  shows no other user text and the
   *                                                  prompt is long enough to be
   *                                                  distinctive: it survives a shape
   *                                                  change in (1)/(2) instead of failing
   *                                                  the turn at the 8 s grace timer.
   *
   * `other` is only ever raised on *text we can read* ("another prompt went out"), which
   * is why the app's own confirm POST (`count=1&ofs=2&req0___data__=IgIIAQ==`, no text
   * anywhere) is neutral rather than a false "someone is typing here" alarm.
   */
  function classifyWrite(body, prompt) {
    var want = normText(prompt);
    var text = body == null ? '' : String(body);
    var own = false;
    var other = false;
    var sawOp = false;
    var m;
    PAYLOAD_RE.lastIndex = 0;
    while ((m = PAYLOAD_RE.exec(text))) {
      sawOp = true;
      var opText = normText(extractUserOp(m[1]).text);
      var draft = normText(extractContextDraft(m[1]));
      if (want && (opText === want || draft === want)) own = true;
      else if (opText || draft) other = true;
    }
    if (!own && !other && want.length >= LITERAL_MIN_LEN) {
      own = containsLiteral(text, want);
    }
    return { own: own, other: other, sawOp: sawOp, want: want };
  }

  function containsLiteral(text, want) {
    // Four forms of the same body: raw, with '+' as the space it means in a form body, and
    // the percent-decoded version of each. decodeURIComponent alone is not enough — it
    // leaves '+' alone, and the app's own bodies use it.
    var forms = [text, text.replace(/\+/g, ' ')];
    for (var i = 0; i < forms.length; i++) {
      if (normText(forms[i]).indexOf(want) !== -1) return true;
      var decoded = forms[i];
      try { decoded = decodeURIComponent(forms[i]); } catch (e) { /* malformed escape */ }
      if (normText(decoded).indexOf(want) !== -1) return true;
    }
    return false;
  }

  /**
   * Text to hand downstream, given what was already handed over.
   * Covers both semantics without having to know which one Gemini uses today:
   *   - snapshot that grew    ("ok"        -> "ok done")  => " done"
   *   - pure delta stream     ("ok"        -> "done")     => "done"
   *   - snapshot that shrank  ("ok done"   -> "ok")       => ""
   */
  function diffText(prev, next) {
    var p = prev || '';
    var n = next || '';
    if (n === p) return '';
    if (p && n.indexOf(p) === 0) return n.slice(p.length);
    if (p && p.indexOf(n) === 0) return '';
    return n;
  }

  function isFinal(turn) {
    if (!turn) return false;
    if (turn.flag === 1) return true;
    return typeof turn.candidateState === 'number' && turn.candidateState >= 2;
  }

  /**
   * Strip the channel's internal directive tags (`<StyleElicitation />` and kin)
   * from model text. They are CamelCase self-closing XML-ish tags the web app
   * consumes; they are not model output, so only that exact shape is removed —
   * lowercase HTML in real answers and anything inside code blocks is left alone.
   */
  function cleanInternalTags(text) {
    return String(text == null ? '' : text)
      // The app's own scaffolding arrives as paired blocks, e.g.
      //   <Tag name="Ambient Context" type="system"> … </Tag>
      // Measured on a real turn: Ambient Context, Constraint Adherence,
      // Grounded Persona. None of it is model output.
      .replace(/<Tag\b[^>]*>[\s\S]*?<\/Tag>/g, '')
      // A block whose closing tag never arrived: drop the marker, keep the prose.
      .replace(/<\/?Tag\b[^>]*>/g, '')
      // Self-closing CamelCase directives, e.g. <StyleElicitation />
      .replace(/<\/?[A-Z][A-Za-z0-9_]*(\s[^<>]*)?\/>/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Stateful streaming filter for internal directive tags (`<Tag ...>...</Tag>` and
   * CamelCase self-closing directives like `<StyleElicitation />`). Bounded so an
   * unclosed `<` or `<Tag` never stalls a live stream forever.
   */
  function createTagScrubber() {
    var held = '';
    var MAX_TAG_BLOCK = 4096;
    var MAX_SELF_CLOSING = 256;

    function findHoldStart(buf) {
      var idx = 0;
      while (idx < buf.length) {
        var lt = buf.indexOf('<', idx);
        if (lt === -1) return -1;
        var rest = buf.slice(lt);
        // Possible start of `<Tag` block or `</Tag>`
        if (rest.length <= 4 && ('<Tag'.indexOf(rest) === 0 || '</Ta'.indexOf(rest) === 0)) return lt;
        if (/^<Tag(?:\s|>|$)/.test(rest)) {
          if (rest.indexOf('</Tag>') === -1) {
            return rest.length < MAX_TAG_BLOCK ? lt : -1;
          }
          idx = rest.indexOf('</Tag>') + lt + 6;
          continue;
        }
        // Possible CamelCase self-closing directive, e.g. `<StyleElicitation />`
        if (/^<\/?[A-Z][A-Za-z0-9_]*(?:\s[^<>]*)?$/.test(rest)) {
          return rest.length < MAX_SELF_CLOSING ? lt : -1;
        }
        idx = lt + 1;
      }
      return -1;
    }

    function stripInline(text) {
      return String(text == null ? '' : text)
        .replace(/<Tag\b[^>]*>[\s\S]*?<\/Tag>/g, '')
        .replace(/<\/?Tag\b[^>]*>/g, '')
        .replace(/<\/?[A-Z][A-Za-z0-9_]*(\s[^<>]*)?\/>/g, '');
    }

    return {
      push: function (chunk) {
        var raw = held + String(chunk == null ? '' : chunk);
        var holdAt = findHoldStart(raw);
        if (holdAt >= 0) {
          held = raw.slice(holdAt);
          return stripInline(raw.slice(0, holdAt));
        }
        held = '';
        return stripInline(raw);
      },
      flush: function () {
        var out = cleanInternalTags(held);
        held = '';
        return out;
      }
    };
  }

  /**
   * Turn bare generated-image URLs into markdown images so chat clients can
   * render them inline. Image generation output arrives as a plain URL to
   * googleusercontent; as text alone, clients show a dead link.
   * Conservative by design: if the text already carries a markdown image, leave
   * it untouched (one pass, no nesting); only googleusercontent URLs and URLs
   * that plainly end in an image extension are converted.
   */
  var IMAGE_URL_RE = /https?:\/\/[^\s<>()]*(?:googleusercontent\.com\/[^\s<>()]*|\.(?:png|jpe?g|webp|gif))(?:\?[^\s<>()]*)?/g;

  function enhanceImageLinks(text) {
    var t = String(text == null ? '' : text);
    if (t.indexOf('![') !== -1) return t;
    return t.replace(IMAGE_URL_RE, function (url) {
      // `/image_generation_content/` is a dead placeholder for an image the page
      // holds in a blob URL; the host substitutes the real, locally served URL.
      // Turning it into markdown here would nest one image inside another.
      if (url.indexOf('image_generation_content') !== -1) return url;
      return '![imagem gerada](' + url + ')';
    });
  }

  return {
    toBytes: toBytes,
    parseFrames: parseFrames,
    extractTurn: extractTurn,
    extractUserOp: extractUserOp,
    extractContextDraft: extractContextDraft,
    classifyWrite: classifyWrite,
    normText: normText,
    diffText: diffText,
    isFinal: isFinal,
    cleanInternalTags: cleanInternalTags,
    createTagScrubber: createTagScrubber,
    enhanceImageLinks: enhanceImageLinks,
  };
});
