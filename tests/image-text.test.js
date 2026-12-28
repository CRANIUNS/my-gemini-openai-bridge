/*
 * image-text.test.js — the dead image token, and the stream filter that keeps it
 * off the wire.
 *
 * Real shapes (from a captured reply, docs/protocol.md):
 *   **<http://googleusercontent.com/image_generation_content/16_1151>**
 *   [http://googleusercontent.com/image_generation_content/11_1151](http://...)
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { stripImageTokens, mergeImage, createPlaceholderScrubber } = require('../native-host/image-text.js');

const TOKEN = 'http://googleusercontent.com/image_generation_content/16_1151';

test('stripImageTokens: token cru sai do texto sem levar o resto', () => {
  assert.strictEqual(
    stripImageTokens('Aqui está:\n\n' + TOKEN + '\n\nPronto.'),
    'Aqui está:\n\n\n\nPronto.'
  );
});

test('stripImageTokens: autolink <token> sai inteiro, sem <> orfao', () => {
  assert.strictEqual(stripImageTokens('Veja **<' + TOKEN + '>** ok'), 'Veja **** ok');
});

test('stripImageTokens: link markdown duplicado nao deixa casca vazia', () => {
  assert.strictEqual(stripImageTokens('[' + TOKEN + '](' + TOKEN + ')'), '');
});

test('stripImageTokens: texto sem token passa intacto', () => {
  const text = 'Fale sobre http://googleusercontent.com/image_generation_content/ e sobre aipo';
  assert.strictEqual(stripImageTokens(text), text);
});

test('mergeImage: troca o token pela imagem que servimos', () => {
  assert.strictEqual(
    mergeImage('Desenho:\n<' + TOKEN + '>', 'http://127.0.0.1:8765/v1/images/ab12.png'),
    'Desenho:\n![imagem gerada](http://127.0.0.1:8765/v1/images/ab12.png)'
  );
});

test('mergeImage: resposta sem token recebe a imagem anexada', () => {
  assert.strictEqual(
    mergeImage('pronto', 'http://h/v1/images/a.png'),
    'pronto\n\n![imagem gerada](http://h/v1/images/a.png)'
  );
});

test('scrubber: token inteiro em um delta nao passa', () => {
  const s = createPlaceholderScrubber();
  assert.strictEqual(s.push('resposta <' + TOKEN + '> fim'), 'resposta  fim');
  assert.strictEqual(s.flush(), '');
});

test('scrubber: token partido em pedacos nunca vaza, e o texto normal sobrevive', () => {
  const s = createPlaceholderScrubber();
  const parts = ['A resposta', ' <http://googl', 'eusercontent.com/image_gener', 'ation_content/16', '_1151> e', ' segue'];
  let out = '';
  for (const p of parts) out += s.push(p);
  out += s.flush();
  // Dois espacos onde o token estava: markdown colapsa espacos na renderizacao,
  // entao nao vale mexer no texto do modelo por causa disso.
  assert.strictEqual(out, 'A resposta  e segue');
});

test('scrubber: cauda ambigua e retida e depois liberada, sem perder caractere', () => {
  const s = createPlaceholderScrubber();
  // 'h' pode virar 'http://...': fica retido, mas o flush devolve tudo.
  const first = s.push('fim h');
  assert.strictEqual(first, 'fim ');
  assert.strictEqual(s.flush(), 'h');
});

test('scrubber: digitos depois do host continuam sendo retidos ate saber o id', () => {
  const s = createPlaceholderScrubber();
  const head = s.push('ok <http://googleusercontent.com/image_generation_content/12');
  assert.strictEqual(head, 'ok ');
  assert.strictEqual(s.push('3> depois'), ' depois');
  assert.strictEqual(s.flush(), '');
});

test('scrubber: https e subdominio lh3 partidos entre deltas nao vazam', () => {
  const cases = [
    ['veja ', 'https://google', 'usercontent.com/image_generation_content/', '99_1', ' fim'],
    ['veja <', 'https://lh3.goog', 'leusercontent.com/image_gener', 'ation_content/16_1151>', ' fim']
  ];
  for (const parts of cases) {
    const s = createPlaceholderScrubber();
    let out = '';
    for (const p of parts) out += s.push(p);
    out += s.flush();
    assert.strictEqual(out, 'veja  fim');
  }
});
