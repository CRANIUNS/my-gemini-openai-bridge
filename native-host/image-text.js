/*
 * image-text.js — what to do with the image token Gemini writes inside the reply.
 *
 * Evidence (tools/capture/probe-image.js + docs/protocol.md): a generated image
 * exists in the page only as an `img[src^="blob:"]`, and the *text* the channel
 * carries does not reference the image at all — it carries a token shaped like
 *
 *     <http://googleusercontent.com/image_generation_content/16_1151>
 *
 * which is dead from the outside (curl: 404) and only the app can turn into
 * pixels. We replace that token with a URL we actually serve, and we delete it
 * when we have no image to offer: a link that 404s is worse than no link.
 *
 * The scrubber exists because streaming cannot be rewritten after the fact: a
 * client that received the token in a delta would keep a broken link forever, so
 * a delta that could still be part of a token is held back until it is known.
 */
'use strict';

const IMG_END = 'image_generation_content/';
const IMG_DOMAIN = 'googleusercontent.com/' + IMG_END;
const IMG_START = 'http://' + IMG_DOMAIN;
const IMG_SCHEMES = ['http://', 'https://'];
const HOST_PREFIX_RE = /^([a-z0-9-]+\.)*googleusercontent\.com\/image_generation_content\//i;
const PARTIAL_HOST_RE = /^[a-z0-9.-]*$/i;

/** A complete token, with the `<...>` (autolink) or `[...](...)` wrappers the model adds. */
const TOKEN_RE = /<?https?:\/\/[^\s<>()[\]{}]*image_generation_content\/[^\s<>()[\]{}]+>?/g;

/** Leftovers once the URL is gone: an empty autolink or an empty markdown link. */
const EMPTY_WRAPPER_RE = /(\[\s*\]\(\s*\)|<\s*>)/g;

function stripImageTokens(text) {
  return String(text == null ? '' : text)
    .replace(TOKEN_RE, '')
    .replace(EMPTY_WRAPPER_RE, '');
}

/** Markdown image the client can fetch from us. */
function imageMarkdown(url) {
  return '![imagem gerada](' + url + ')';
}

/**
 * Put a served image into the reply. A token in the text is replaced; a reply
 * that never mentioned the image gets it appended.
 */
function mergeImage(text, url) {
  const md = imageMarkdown(url);
  const t = String(text == null ? '' : text).trim();
  const withToken = t.replace(TOKEN_RE, md).replace(EMPTY_WRAPPER_RE, '').trim();
  if (withToken !== t) return withToken;
  return t ? t + '\n\n' + md : md;
}

/**
 * Could this suffix still grow into an image token? Used to decide how much of a
 * streamed delta must be withheld. Wrapper characters are kept with the suffix
 * because they belong to the token when it turns out to be one.
 */
function couldStartToken(suffix) {
  let s = suffix;
  if (s.charAt(0) === '<' || s.charAt(0) === '[') s = s.slice(1);
  if (!s) return true; // a lone wrapper character may be the start of a token
  for (let i = 0; i < IMG_SCHEMES.length; i++) {
    const scheme = IMG_SCHEMES[i];
    if (scheme.indexOf(s) === 0) return true; // 'h', 'http://', 'https://' still growing
    if (s.indexOf(scheme) === 0) {
      const rest = s.slice(scheme.length);
      if (!rest) return true;
      const m = HOST_PREFIX_RE.exec(rest);
      if (m) {
        // Past the host/path the token's tail is unknown (an id, an underscore, then maybe
        // a '>' — the model writes both `<token>` and a bare token). Only a terminator
        // proves it is over: whitespace or a bracket.
        return /^[^\s<>()[\]{}]*$/.test(rest.slice(m[0].length));
      }
      if (IMG_DOMAIN.indexOf(rest) === 0) return true; // 'googleusercontent.com/image_g...'
      if (PARTIAL_HOST_RE.test(rest)) {
        if (rest.indexOf('googleusercontent.com') === -1) {
          // Could still be a subdomain prefix like 'lh3.' or 'lh3.googl'
          return (
            rest.endsWith('.') ||
            'googleusercontent.com'.indexOf(rest) === 0 ||
            /^[a-z0-9-]+(\.[a-z0-9-]+)*\.?$/i.test(rest)
          );
        }
        return false;
      }
      const lower = rest.toLowerCase();
      const idx = lower.indexOf('googleusercontent.com/');
      if (idx >= 0) {
        const hostPart = lower.slice(0, idx);
        const pathPart = lower.slice(idx + 'googleusercontent.com/'.length);
        if (/^([a-z0-9-]+\.)*$/i.test(hostPart) && IMG_END.indexOf(pathPart) === 0) return true;
      }
      if (/^([a-z0-9-]+\.)*googleusercontent\.com\/$/i.test(lower)) return true;
      if (/^([a-z0-9-]+\.)+$/i.test(lower)) return true;
      if (/^([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(lower)) {
        const lastLabel = lower.slice(lower.lastIndexOf('.') + 1);
        if ('googleusercontent'.indexOf(lastLabel) === 0 || 'com'.indexOf(lastLabel) === 0) return true;
      }
    }
  }
  return false;
}

/**
 * Stateful filter for a live stream: push() returns the text that is safe to send
 * now and withholds the tail that could still become a token; flush() releases it
 * once the turn is over. Bounded: a withheld tail is at most one token long, so a
 * stream never stalls for more than a delta.
 */
function createPlaceholderScrubber() {
  let held = '';
  const maxHold = 96; // generous bound for https://<subdomain>.googleusercontent.com/.../<id>

  return {
    push(text) {
      const raw = held + String(text == null ? '' : text);
      // Order matters: decide what to withhold BEFORE stripping. A token can end
      // without a wrapper, so a partial one is indistinguishable from a complete
      // one — stripping first would delete the very tail we must keep.
      const max = Math.min(raw.length, maxHold);
      for (let n = max; n >= 1; n--) {
        const suffix = raw.slice(raw.length - n);
        if (couldStartToken(suffix)) {
          held = suffix;
          return stripImageTokens(raw.slice(0, raw.length - n));
        }
      }
      held = '';
      return stripImageTokens(raw);
    },
    flush() {
      const out = stripImageTokens(held);
      held = '';
      return out;
    }
  };
}

module.exports = { stripImageTokens, mergeImage, imageMarkdown, createPlaceholderScrubber };
