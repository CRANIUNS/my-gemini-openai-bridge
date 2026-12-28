# O canal do Gemini web — o que está confirmado

Este documento registra **apenas** o que foi observado em captura real da aba
`gemini.google.com/app` (Chrome/158, sessão logada, conta gratuita). O que não foi
observado está na última seção, marcado como não confirmado — nada aqui foi inferido
de documentação de terceiros nem "completado por analogia".

Fixture de referência: `tests/fixtures/processSession-stream.txt` (turno real
respondido com `"ok"`), `processSession-stream-blocked.txt` (turno bloqueado),
`op-batch.txt` (POST de envio), `commit.txt`. Os testes em `tests/wire.test.js`
rodam contra esses arquivos.

## 1. Sequência de um turno

| # | Pedido | Resultado observado |
|---|--------|---------------------|
| 1 | `POST https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&RID=<int>`, corpo `count=0` | handshake curto: `51\n[[0,["c","<SID>","",8,15,30000]]]` |
| 2 | `POST .../v1/processSession?VER=8&gsessionid=<gs>`, corpo `count=2&ofs=0&req0___data__=<ctx>&req1___data__=<texto>` | aceita o envio |
| 3 | `GET .../v1/processSession?gsessionid=<gs>&VER=8&RID=rpc&SID=<sid>&AID=0&CI=0&TYPE=xmlhttp` | **stream da resposta** |
| 4 | `POST` com `count=1&ofs=2&req0___data__=IgIIAQ%3D%3D` | fecha/confirma o turno |

No corpo do passo 2 há dois ops protobuf distintos:

- `req0___data__` = op `#1`, opaco: `{1:1, 2:"<contexto>", 3:"pt", 4:"<uuid>", 5:{1:1,5:1}, 2:0, 8:{5:{1:<blob ~2 KB>, 4:1}}}`;
- `req1___data__` = op `#2`: `{1:1, 9:{1:"<prompt>"}}` — o texto do usuário vive em `2.9.1`.

O blob de ~2 KB dentro de `2.8.5.1` não foi decodificado. É a razão de o bridge
**não** montar requisições por conta própria: ele digita na UI real e deixa o app
construir o pedido.

## 2. Framing do stream

```
<len>\n<payload><LF>
```

- `<len>` é a contagem do payload **incluindo o LF final** (é exatamente o bug que o
  teste "o `<len>` do cabeçalho conta o LF final do payload" trava);
- `payload` é JSON: `[[<seq>,["<base64 protobuf>"]]]`;
- um payload pode trazer mais de um blob, e o mesmo `<seq>` pode repetir.

## 3. Caminhos protobuf relevantes (dentro do blob de um frame)

| Caminho | Conteúdo |
|---------|----------|
| `2.1` | número de sequência do frame |
| `2.7.1.1` | flag de fim de turno (`1` = final) |
| `2.7.1.2.1` | id da resposta (`r_…`) |
| `2.7.1.4.4.2.1` / `.4.4.2.2` | id da conversa (`c_…`) / id da resposta |
| `2.7.1.4.4.5.1` | id do candidato (`rc_…`) |
| `2.7.1.4.4.5.2.1` | **texto do assistente** |
| `2.7.1.4.4.5.9.1` | estado do candidato (`>=2` = final) |

Ids vistos numa sessão real: conversa `c_c990e8e6a9845786`, resposta
`r_4854a406dcc9faa4`, candidato `rc_bb5b609fae38d0e4`, contexto `cf41b0e0dd7d53e5`.
Modelo exibido `4 Hydrogen`, id `gemini-4-gluon`; também observado `3.5 Flash Lite`
(sem id confirmado). Aviso de cota apareceu no RPC `VxUbXb`.

## 4. Como o envio é feito (e por que não é por protocolo)

Validado na mesma instância, via CDP, e **corrigido depois por evidência medida**
(2026-12-15, dump `/tmp/cap5.json` analisado por `tools/capture/analyze.js`):

1. inserir o prompt **pelo modelo do editor**: a instância do Quill vive em
   `rich-textarea.__quill` e `setText(prompt, 'user')` é o único caminho observado que
   o app enxerga de verdade;
2. clicar em `button[aria-label="Enviar mensagem"]` (com fallback de Enter no editor).

**Por que não basta `execCommand('insertText')` no DOM** (a validação original acima
estava errada): o texto fica visível em `div.ql-editor`, mas **não entra no modelo do
editor**. O app então monta o write POST com o op de contexto (~2,7 KB) e **sem texto
em protobuf 2.9.1**; o GET de streaming abre, nenhum frame chega, e o cliente espera
até o timeout. O mesmo sintoma aparece quando alguém digita na aba durante um turno.

**A verificação de envio é semântica, no fio, com hierarquia de evidência.** O turno só
conta como enviado quando o corpo de um write POST prova que o nosso texto saiu. Três
tiers, tentados nessa ordem:

| # | Evidência | Onde foi medido |
|---|---|---|
| 1 | o op próprio do prompt (`2.9.1`) | `req1___data__` de `op-batch.txt` |
| 2 | o rascunho dentro do **op de contexto**: payload → `.8.5.1.1.1` | `req0___data__` de `op-batch.txt`, `len=15`, texto `"diga apenas: ok"` |
| 3 | o prompt literal no corpo decodificado (cru, `+` como espaço, e o percent-decoded de cada) | rede de segurança para mudança de formato |

O tier 3 só é tentado quando o corpo **não** mostra nenhum outro texto de usuário legível
e o prompt tem **≥ 12 caracteres** (prompt curto colide por substring: `"oi"` casa em
qualquer lugar). É deliberadamente a última linha, e existe porque perder a resposta é
pior do que uma atribuição incerta.

O índice do op **não é fixo** — no `req0` o rascunho está no op `1`, no `req1` o texto
está no op `2` —, então o tier 2 varre todos os campos wire-2 do payload em vez de
assumir uma posição.

**`other` só sobe com texto legível.** O POST de confirmação do app
(`count=1&ofs=2&req0___data__=IgIIAQ%3D%3D`) não tem texto em lugar nenhum e por isso é
**neutro**. Antes ele era lido como "alguém digitou nesta aba durante o turno" e a
resposta era descartada.

**Atribuição ≠ entrega (regra do projeto).** A evidência de rede decide *de quem* é o
turno; ela nunca decide *se* o texto chega ao cliente. Consequências (revisado
2026-12-17):

- texto de outra pessoa no write → `FOREIGN_TURN` (HTTP 409, `tab_conflict`), em vez de
  entregar a resposta alheia ao pedido;
- nenhum outro texto legível **e** nenhum texto no stream → o bridge espera **8 s**
  (janela de graça, re-armada a cada novo GET de stream e cancelada no primeiro
  caractere) e só então falha com `EMPTY_SUBMIT`;
- texto que apareceu **nunca é jogado fora**: se o texto chegou antes de a confirmação
  chegar, o turno é entregue assim mesmo, marcado `attribution: 'late'` no `x_bridge`
  (confirmação no write → `'wire'`);
- cada GET de stream é ligado ao pedido em voo (o dono do stream), então frames de um
  turno antigo não alimentam o pedido novo;
- o botão de enviar fica **habilitado mesmo com o composer vazio**, então o estado do
  botão nunca serve como sinal de "tem texto";
- durante a geração, o botão vira "parar/interromper"; após o fim do turno, o estado
  "gerando" persiste alguns segundos — o bridge espera esse estado passar (até 10 s)
  antes do próximo turno, porque a fila FIFO entrega pedidos em sequência.

O app **refaz o turno sozinho** quando o envio falha: abriu uma segunda sessão e um
segundo GET. O bridge assume isso: ele marca "turno iniciado" quando vê um novo GET
de streaming, não quando clica em enviar — e cada novo GET re-arma a janela de graça
de 8 s (a guilhotina de 2 s cortava exatamente o retry e descartava a resposta real).

## 5. Imagem gerada — medido (2026-12-16)

Um pedido de imagem produz **duas coisas separadas**, e só uma delas serve:

1. **No texto do turno** (o que o bridge entrega ao cliente) vem um token:

   ```
   <http://googleusercontent.com/image_generation_content/16_1151>
   ```

   Esse token **não é um arquivo**: `curl` nele dá 404, e buscá-lo **de dentro da própria
   aba** também falha antes de a requisição sair do browser.

2. **Na página**, a imagem é `img[src^="blob:"]`:

   | propriedade | valor observado |
   |---|---|
   | `src` | `blob:https://gemini.google.com/<uuid>` |
   | tamanho | `1408x768` |
   | `alt` | `, gerada com IA` |
   | container | `div.overlay-container`, com `<button class="image-button">` (baixar / editar) |

### Como foi medido

Instrumento: `tools/capture/probe-image.js` (CDP na aba; modos de leitura ou dirigindo o turno).

| medida | como | resultado |
|---|---|---|
| o token resolve de dentro da aba? | `probe-image.js --fetch-status <token>` | `Failed to fetch` **e zero evento** em `Network.responseReceived` → a requisição nunca é despachada (bloqueio de `connect-src` na página) |
| controle do mesmo instrumento (URL same-origin) | `probe-image.js --fetch-status https://gemini.google.com/app` | `200 text/html` e evento de rede presente → o instrumento funciona, o bloqueio é do token |
| `fetch(blob:…)` da própria imagem | modo padrão do probe | `Failed to fetch` → o `connect-src` também barra `blob:` |
| ler os bytes por canvas | modo padrão do probe | **funciona**: a 1024×559, PNG = 138.602 chars base64, JPEG q=0.85 = 16.719 chars |
| o token está no DOM? | modo padrão do probe | `placeholderInDom: null` → o app não deixa o token no DOM; troca por `<img>` |
| frames crus do stream via CDP | `Network.getResponseBody` | stub de ~300 bytes: o RPC de streaming **não** é legível por fora; a leitura confiável é a da própria extensão |

Consequência de projeto: o token é tratado como **sinal** ("este turno tem imagem"), nunca
como fonte de bytes. A fonte é o blob, lido na página e levado por canvas.

### Quanto tempo até a imagem ficar legível

O `probe-image.js` registra uma linha do tempo (`timeline: [{ms, blobImages, fresh}]`) desde
o clique em enviar. O que foi observado:

- um turno real **não** tinha a imagem legível 87 s após o envio, e ela apareceu depois;
- numa observação seguinte, a imagem de um turno ainda em andamento ficou legível ~12–18 s
  depois (com o turno **ainda rodando**).

Ou seja: a imagem chega **depois** do texto, e o intervalo observado vai de ~18 s a >87 s.
Por isso a extensão espera até **90 s** e só quando o token apareceu no texto do turno
(`IMAGE_WAIT_MS` em `content-main.js`); turno de texto não paga espera. Atenção: o host corta
o pedido em 180 s (`requestTimeoutMs`), então um turno de imagem lento (geração ~90 s + espera)
pode chegar perto do teto — risco conhecido, não medido.

Detalhe operacional que o probe revelou: enquanto há turno em andamento, o botão de enviar
**não existe** — no lugar dele fica `Parar resposta`. Digitar nesse momento não envia nada,
o que é a mesma razão do `BUSY`/fila do bridge.

## 6. Não confirmado (não use como verdade)

- **Snapshot vs delta.** A resposta observada tinha 2 caracteres, e os frames 5–7
  trouxeram o texto completo repetido, o que é compatível com as duas semânticas. O
  bridge mantém as duas leituras e entrega a maior (`content-main.js:finish`). Se um
  turno longo mostrar delta puro, ainda funciona; mostrar os dois **não** funciona se
  o servidor alternar entre os dois modos em um mesmo turno.
- **Seleção de modelo.** Nunca foi capturado o pedido que troca de modelo, então o
  bridge não oferece troca: `/v1/models` anuncia só `gemini-auto`, e qualquer outro
  id recebe 404 `model_not_found` em vez de ser aceito e ignorado.
- **Histórico.** O bridge envia apenas a última mensagem do usuário; não há replay de
  contexto (o app mantém o histórico da conversa aberta, o que é um comportamento
  diferente e deliberado: ver README).
- **Tool calling / system prompt.** Nada disso foi observado neste canal (imagem gerada foi:
  ver §5). O bridge não envia `system` e não oferece tools.
- **Cota e bloqueios.** Um turno bloqueado termina com frame final de texto vazio —
  tratado como erro (`empty_response`), nunca como resposta vazia.
- **Formato exato de erros HTTP** do canal Punctual: só foi observado o aviso de cota
  em RPC separado.

## 7. Como reconferir

O observador usado na investigação está descrito em `docs/recaptura.md`. Sempre que
um parser for alterado, rode `node --test tests/*.test.js` contra as fixtures reais antes de
confiar na mudança.
