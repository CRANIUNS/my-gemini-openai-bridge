'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const wire = require('../extension/lib/gemini-wire.js');

const FIX = path.join(__dirname, 'fixtures');
const stream = fs.readFileSync(path.join(FIX, 'processSession-stream.txt'), 'utf8');
const blocked = fs.readFileSync(path.join(FIX, 'processSession-stream-blocked.txt'), 'utf8');
const opBatch = fs.readFileSync(path.join(FIX, 'op-batch.txt'), 'utf8');

test('parseFrames: streams reais -> 8 frames nas sequências 1..8', () => {
  const { frames, rest } = wire.parseFrames(stream);
  assert.strictEqual(rest, '', 'nada deve sobrar do stream completo');
  assert.deepStrictEqual(frames.map((f) => f.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('parseFrames: o <len> do cabeçalho conta o LF final do payload', () => {
  // 12 bytes = '[[1,["a"]]]' (11) + LF — o LF final conta no <len>
  const one = '12\n[[1,["a"]]]\n';
  const { frames, rest } = wire.parseFrames(one);
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].seq, 1);
  assert.strictEqual(frames[0].blob, 'a');
  assert.strictEqual(rest, '');
});

test('parseFrames: frame parcial fica no rest e completa ao continuar', () => {
  const nl = stream.indexOf('\n', 300);
  const cutAt = nl + 20; // 20 bytes dentro de um payload: corte garantidamente parcial
  const first = stream.slice(0, cutAt);
  const a = wire.parseFrames(first);
  assert.ok(a.rest.length > 0);
  assert.ok(a.frames.length < 8);
  const b = wire.parseFrames(a.rest + stream.slice(first.length));
  assert.strictEqual(a.frames.length + b.frames.length, 8);
  assert.strictEqual(b.rest, '');
});

test('extractTurn: ids e texto do turno "ok" (captura real)', () => {
  const { frames } = wire.parseFrames(stream);
  const turns = frames.map((f) => wire.extractTurn(f.blob)).filter(Boolean);
  const withText = turns.filter((t) => t.text && t.text.length);
  assert.ok(withText.length >= 1, 'deve haver frame com texto');
  assert.strictEqual(withText[0].text, 'ok');
  assert.strictEqual(withText[0].candidateId, 'rc_bb5b609fae38d0e4');
  assert.strictEqual(withText[0].convId, 'c_c990e8e6a9845786');
  assert.strictEqual(withText[0].responseId, 'r_4854a406dcc9faa4');
  const oks = turns.filter((t) => t.text === 'ok');
  assert.strictEqual(wire.isFinal(oks[0]), false, 'primeiro frame do texto: ainda em curso');
  assert.strictEqual(wire.isFinal(oks[oks.length - 1]), true, 'ultimo frame do texto: fim do turno');
});

test('extractTurn: turno bloqueado termina marcado como final e SEM texto', () => {
  // Fixture = o 1o envio, bloqueado pela cota: o stream entrega o esqueleto do
  // turno (candidato, ids), marca o fim... e não traz nenhum texto. O bridge tem
  // que tratar isso como falha explícita, nunca como resposta vazia.
  const { frames, rest } = wire.parseFrames(blocked);
  assert.strictEqual(rest, '');
  const turns = frames.map((f) => wire.extractTurn(f.blob)).filter(Boolean);
  const final = turns.find(wire.isFinal);
  assert.ok(final, 'o frame final existe');
  assert.strictEqual(final.candidateId, 'rc_a045e894feb17e0f');
  assert.strictEqual(final.text, '');
  assert.ok(!turns.some((t) => t.text && t.text.length), 'nenhum frame traz texto');
});

test('extractTurn: blob que não é protobuf devolve null, sem exceção', () => {
  const { frames } = wire.parseFrames(stream);
  assert.strictEqual(frames[0].seq, 1);
  assert.strictEqual(wire.extractTurn(frames[0].blob), null, 'seq=1 é um marcador opaco');
  assert.strictEqual(wire.extractTurn('@@@nao-e-base64@@@'), null);
});

test('extractUserOp: texto do usuário sai do op Punctual real', () => {
  const m = /req1___data__=([^&]*)/.exec(opBatch);
  assert.ok(m, 'fixture deve conter req1___data__');
  assert.deepStrictEqual(wire.extractUserOp(m[1]), { text: 'diga apenas: ok' });
});

test('extractUserOp: op de contexto (req0) não devolve texto de usuário', () => {
  const m = /req0___data__=([^&]*)/.exec(opBatch);
  assert.strictEqual(wire.extractUserOp(m[1]).text, null);
});

test('diffText: cobre snapshot crescente, delta puro e snapshot que encolhe', () => {
  assert.strictEqual(wire.diffText('', 'ok'), 'ok');
  assert.strictEqual(wire.diffText('ok', 'ok'), '');
  assert.strictEqual(wire.diffText('ok', 'ok, tudo'), ', tudo');
  assert.strictEqual(wire.diffText('ok', ' done'), ' done');
  assert.strictEqual(wire.diffText('ok done', 'ok'), '');
});

// cleanInternalTags: diretrizes internas do canal saem, conteudo real fica
test('cleanInternalTags: remove tag de diretriz interna', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  assert.equal(
    wire.cleanInternalTags('Aqui está: <StyleElicitation />pronto'),
    'Aqui está: pronto'
  );
});
test('cleanInternalTags: preserva HTML minusculo e multi-linha', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  const src = 'use <br> sim\n\n\n\n<div class="x">ok</div>\n';
  assert.equal(wire.cleanInternalTags(src), 'use <br> sim\n\n<div class="x">ok</div>');
});

// enhanceImageLinks: URL de imagem gerada vira markdown renderizavel
test('enhanceImageLinks: converte URL do googleusercontent', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  assert.equal(
    wire.enhanceImageLinks('Aqui está: https://lh3.googleusercontent.com/image_generation_content/11_1151 confira'),
    'Aqui está: https://lh3.googleusercontent.com/image_generation_content/11_1151 confira'
  );
});
test('enhanceImageLinks: nao converte link comum nem duplica markdown existente', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  assert.equal(
    wire.enhanceImageLinks('veja https://example.com/docs e ![x](https://lh3.googleusercontent.com/a)'),
    'veja https://example.com/docs e ![x](https://lh3.googleusercontent.com/a)'
  );
});
test('enhanceImageLinks: converte URL que termina em extensao de imagem', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  assert.equal(
    wire.enhanceImageLinks('https://exemplo.com/foto.png'),
    '![imagem gerada](https://exemplo.com/foto.png)'
  );
});

// cleanInternalTags: blocos de diretriz do sistema (vazamento de prompt) saem
test('cleanInternalTags: remove bloco <Tag type="system"> pareado', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  const src = [
    'Resposta real ao usuário.',
    '<Tag name="Ambient Context" type="system">',
    'usuário está em conversa casual',
    '</Tag>',
    'Segunda linha da resposta.'
  ].join('\n');
  assert.equal(
    wire.cleanInternalTags(src),
    'Resposta real ao usuário.\n\nSegunda linha da resposta.'
  );
});
test('cleanInternalTags: abertura orfa nao leva o conteudo junto', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  assert.equal(
    wire.cleanInternalTags('antes <Tag name="Grounded Persona" type="system"> depois'),
    'antes  depois'
  );
});
test('enhanceImageLinks: placeholder morto nao vira markdown (o host substitui)', () => {
  const wire = require('../extension/lib/gemini-wire.js');
  const dead = 'http://googleusercontent.com/image_generation_content/16_1151';
  assert.equal(wire.enhanceImageLinks('aqui: ' + dead), 'aqui: ' + dead);
});

/* ------------------------------------------------------------------ classificação do write */

// classifyWrite é a única evidência que separa um turno que o bridge iniciou de um
// turno digitado à mão. O fixture é um POST de envio REAL, então estes testes travam
// o comportamento contra a captura, não contra suposições.
const commit = fs.readFileSync(path.join(FIX, 'commit.txt'), 'utf8');

test('classifyWrite: o prompt sai do op de contexto do write real (req0)', () => {
  const req0 = /req0___data__=([^&]*)/.exec(opBatch)[1];
  assert.strictEqual(wire.extractUserOp(req0).text, null, 'o op próprio (2.9.1) não existe aqui');
  assert.strictEqual(wire.extractContextDraft(req0), 'diga apenas: ok');
  const v = wire.classifyWrite(opBatch, 'diga apenas: ok');
  assert.strictEqual(v.own, true, 'o prompt está no write: o turno é nosso');
  assert.strictEqual(v.other, false, 'nenhum texto alheio apareceu');
});

test('classifyWrite: o prompt no op próprio (req1) também confirma', () => {
  const only = /req1___data__=([^&]*)/.exec(opBatch)[0];
  const v = wire.classifyWrite(only, 'diga apenas: ok');
  assert.strictEqual(v.own, true);
  assert.strictEqual(v.other, false);
});

test('classifyWrite: nenhum texto alheio onde nao ha texto de usuario (nunca falso positivo)', () => {
  // O POST de confirmação do app (count=1&ofs=2, op sem texto) e o op de contexto
  // sozinho NÃO podem marcar "outro prompt" — era isso que fazia um turno legítimo
  // morrer com EMPTY_SUBMIT aos 2 s.
  const neutral = wire.classifyWrite(commit, 'diga apenas: ok');
  assert.deepStrictEqual({ own: neutral.own, other: neutral.other }, { own: false, other: false });
  const ctxOnly = /req0___data__=([^&]*)/.exec(opBatch)[0];
  const v = wire.classifyWrite(ctxOnly, 'outro prompt qualquer');
  assert.strictEqual(v.own, false);
  assert.strictEqual(v.other, true, 'o draft do contexto é texto legível: prova que o envio não é o nosso');
});

test('classifyWrite: prompt de outra pessoa no op próprio é turno alheio', () => {
  const v = wire.classifyWrite(opBatch, 'escreva um poema sobre o mar');
  assert.strictEqual(v.own, false);
  assert.strictEqual(v.other, true);
});

test('classifyWrite: corpo sem op nenhum (forma nova do app) ainda confirma pelo texto', () => {
  const v = wire.classifyWrite('payload=resposta+longa+com+o+texto+do+usuario+aqui', 'texto do usuario aqui');
  assert.strictEqual(v.own, true);
  assert.strictEqual(v.other, false);
});

test('classifyWrite: prompt curto nao confirma por substring (evita colisao)', () => {
  const v = wire.classifyWrite('body=sem+ops&outro=ok', 'ok');
  assert.strictEqual(v.own, false);
});

test('normText: NBSP e espacos repetidos sao o mesmo espaco', () => {
  assert.strictEqual(wire.normText('a\u00a0 b   c '), 'a b c');
  assert.strictEqual(wire.normText(null), '');
});

test('createTagScrubber: remove bloco <Tag> e diretriz CamelCase partidos entre deltas', () => {
  const s = wire.createTagScrubber();
  const parts = [
    'Oi ',
    '<Ta',
    'g name="Ambient Context" type="system">segredo',
    '</Tag>',
    ' <StyleElic',
    'itation /><b>ok</b>'
  ];
  let out = '';
  for (const p of parts) out += s.push(p);
  out += s.flush();
  assert.strictEqual(out, 'Oi  <b>ok</b>');
});

