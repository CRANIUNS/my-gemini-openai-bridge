# Estado do projeto — log de trabalho (handoff)

> **Versão atual: 0.3.0** na extensão e no host (`extension/manifest.json` e
> `package.json` andam juntos — `/health.version` vem do `package.json`).
> `node --test tests/` = **100/100**.

> Documento de retomada escrito em **2026-12-15**, antes de uma janela sem internet.
> Escrito em pt-BR por ser um log de trabalho para o dono do projeto; o código e os
> documentos técnicos (`docs/protocol.md`, `README.md`) seguem em inglês.
>
> **Atualização do mesmo dia (fim da sessão): o caminho completo está VALIDADO.**
> Teste real devolveu resposta OpenAI-shaped sem tocar na janela; SSE correto
> (`role` → `delta` → `finish_reason` → `[DONE]`); smoke 100% verde incluindo dois
> turnos consecutivos. Correções extras desta etapa: espera do estado "gerando"
> (até 10 s) antes do próximo turno (quebrou pedidos em sequência via fila FIFO),
> `EMPTY_SUBMIT` mapeado no host, e adoção de nonce novo no content script (o canal
> morava em silêncio quando o service worker reinjetava o relay). Faltam apenas as
> **skills permanentes** (§7 item 7). Lições de operação novas na §6, itens 6–8.

> **Etapa imagem + saneamento (2026-12-16).** Implementado, testado e **não** ainda validado
> com o cliente real: a extensão captura a imagem gerada (canvas → base64) e o host a serve
> em `GET /v1/images/<sha16>.<ext>`, trocando o token morto
> (`http://googleusercontent.com/image_generation_content/<n>`) por
> `![imagem gerada](http://127.0.0.1:8765/v1/images/…)`. Evidência nova e decisiva: esse
> token é 404 no `curl` **e** bloqueado dentro da própria aba (CSP `connect-src`; medido com
> controle same-origin no `probe-image.js --fetch-status`), e `fetch(blob:…)` também é barrado
> — o canvas é a única leitura possível. Suíte: **53/53** (`node --test tests/`).
> **Falta: recarregar extensão + aba, reiniciar o host (código novo) e pedir uma imagem pelo
> Vibe — a decisão de manter o markdown no texto depende de o Vibe renderizar imagem.**

> **Etapa 0.3.0 — auditoria de determinismo (2026-12-17).** O sintoma relatado (*"o mistral
> não recebe algumas mensagens; acontece quando o chat responde sem o usuário enviar nada"*)
> tinha **três** causas, todas de descarte silencioso do lado do bridge, não do Gemini:
> (M1) a confirmação de envio só lia o op próprio `2.9.1`, e quando o envio carrega contexto
> o rascunho vive em outro caminho — medido no fixture: `req0___data__` → `.8.5.1.1.1` com
> `"diga apenas: ok"` —, então `confirmed` nunca virava true e o turno morria em `EMPTY_SUBMIT`
> aos 2 s com a resposta real na mão; (M2) o POST de confirmação do próprio app
> (`count=1&ofs=2&req0___data__=IgIIAQ%3D%3D`, sem texto) era lido como "alguém digitou nesta
> aba" e derrubava a resposta; (M3) descartes sem rastro em `background.js`, em `server.js` e
> um caminho do `content-main.js` que podia **nunca responder** (cliente esperando 180 s).
> Regra nova do projeto: **atribuição ≠ entrega** — a evidência de rede decide *de quem* é o
> turno, nunca *se* o texto chega ao cliente; texto que apareceu é entregue, marcado
> `attribution: 'wire' | 'late'`. Também entrou: dono de stream por pedido, janela de graça de
> 8 s (era 2 s), `abort` para a aba no timeout do host, `FOREIGN_TURN` → 409, projeção
> allowlist de campos antes de cruzar para o host, peer loopback + `415` + token opcional, log
> em arquivo. Suíte: **71/71**. Ver §5 e §8-C.

> **Auditoria, correções P0/P1/P2 e validação ao vivo (2026-12-21).** Corrigidos os bugs do
> WIP `tool-shim` em `server.js` (duplicação/vazamento de token em SSE sem `tools`, cauda
> duplicada em `allText`, exceção de `parseToolResponse()` engolida em `settle()`, ausência de
> `type: "function"` no chunk SSE de `tool_calls`), o bug latente de `attribution: 'late'` em
> SSE, o hang do `afterAll` em `tests/api.test.js` e a suíte `tests/tool-shim.test.js`
> (migrada para `node:test`). Entraram também: scrubber `https://`/subdomínios em
> `image-text.js`, `createTagScrubber()` no streaming de `content-main.js`, log sem trecho de
> texto (`len=`/`attr=`) em `host.js`, `?token=` restrito a `/v1/images/*`,
> `MAX_SCHEMA_DEPTH`/`MAX_PATTERN_LENGTH` em `tool-shim.js`, `GEMINI_BRIDGE_IMAGE_DIR` + poda
> LRU (`maxImageFiles: 100`), `maxPromptChars` no host, `created` fixo em `/v1/models`,
> backoff exponencial no SW, suporte Flatpak para `ungoogled-chromium` em `install.js`,
> correção de `tools/capture/{analyze,cdp}.js` e `tools/smoke.sh`, e redação de dados
> sensíveis em `docs/relatorio-captura-original.md`. **Validado ao vivo no
> `ungoogled-chromium`**: `tools/smoke.sh` verde (`attribution: "wire"`, SSE sem duplicação),
> `tool-shim` sync e SSE retornando `tool_calls` válido (`get_time`), `drops` zerados antes e
> depois. No mesmo teste, o 1º turno em aba fria respondeu após os 8 s de
> `EMPTY_SUBMIT_GRACE_MS` (ajustado para **15 s**) e os schemas no `tool-shim.js` foram
> compactados (sem pretty-print) para reduzir parágrafos vazios no Quill. Suíte: **100/100**.

Projeto: `<repo>/gemini-openai-bridge`
Objetivo: expor o `gemini.google.com/app` (já logado numa aba do Chromium) como uma API
**OpenAI-compatible** local, para outros programas consumirem.

---

## 1. Arquitetura (decidida e aprovada)

```
cliente OpenAI  ──HTTP──▶  native host (Node, 127.0.0.1:8765)
                                  │  stdio, framing Native Messaging (4 bytes LE + JSON)
                                  ▼
                           extensão MV3 (Chromium)
                             background.js  (service worker)
                                  │ chrome.tabs.sendMessage
                                  ▼
                        content-isolated.js  ──window.postMessage──▶  content-main.js
                                                                      (mundo MAIN da página)
                                                                      dirige o composer,
                                                                      lê o stream do app
```

Por que duas pontas e não só a extensão: **MV3 não abre porta TCP** — não há API de
servidor no browser. O host nativo (lançado pelo próprio Chromium via Native
Messaging) é quem tem o socket. Alternativa descartada: WebSocket (exigiria também um
servidor, e ainda um `ws://` com framing próprio — mais código para o mesmo resultado).

| Arquivo | Papel |
|---|---|
| `extension/manifest.json` | MV3; 2 content scripts (MAIN: lib+main; ISOLATED: relay); permissões `nativeMessaging,tabs,scripting,alarms` |
| `extension/lib/gemini-wire.js` | UMD puro: `parseFrames`, `extractTurn`, `extractUserOp`, `diffText`, `isFinal`. **O `<len>` do cabeçalho conta o LF final** |
| `extension/background.js` | Porta native, handshake `hello`→`welcome` com retry, keepalive 30 s, escolha/ativação de aba, `ensureInjected` via `chrome.scripting`, timeout 200 s |
| `extension/content-isolated.js` | Relay + nonce; encaminha `ping`/`generate`/`abort` |
| `extension/content-main.js` | Mundo MAIN: insere o prompt no editor, confirma o envio **na rede**, consome o stream |
| `native-host/host.js` | Framing stdio, trace `<- type` / `-> type` |
| `native-host/server.js` | HTTP + fila: `/health`, `/v1/models`, `/v1/chat/completions` (SSE e non-stream) |
| `native-host/native-messaging.js` | `encode`/`Decoder` |
| `native-host/install.js` | Deriva o ID da extensão (sha256 do path → a..p), confere com `Preferences`, gera `run-host.sh` |
| `tools/smoke.sh` | Smoke HTTP com `CURLOPTS` já com `--noproxy` |
| `tools/capture/{cdp,observer,analyze}.js` | Driver CDP, observador in-page, analisador de dumps |

Escopo **v1**: só texto. Sem histórico, sem tool calling, sem seleção de modelo
(documentado no README).

---

## 2. Ambiente local (fatos verificados)

- Node **v26.14.0** em `/usr/bin/node`. `node --test`, `fetch`, `WebSocket` nativos.
- **Sempre** rodar comandos com `env -u LD_LIBRARY_PATH -u LD_PRELOAD`. O AppImage do
  Vibe injeta um `libstdc++` antigo e quebra *qualquer* toolchain — sintoma: `node -v`
  sai vazio e todo `node --check` "falha", inclusive em arquivos corretos. Isso já me
  custou um diagnóstico falso; ver §6.
- Shell = zsh. Proxy global no env (`ALL_PROXY=socks5h://127.0.0.1:10809`): **todo**
  curl para loopback precisa `--noproxy 127.0.0.1,localhost`.
- Chromium **158.0.8127.88** (`/usr/bin/chromium`), perfil de captura
  `~/.vibe/gemini-capture-profile` (logado no Gemini), CDP em `127.0.0.1:9222`,
  flags `--password-store=basic --proxy-server=socks5://127.0.0.1:10809`.
- Comando de lançamento usado:
  ```
  /usr/bin/chromium --remote-debugging-port=9222 \
    --user-data-dir=$HOME/.vibe/gemini-capture-profile \
    --password-store=basic --proxy-server=socks5://127.0.0.1:10809 \
    --no-first-run --no-default-browser-check \
    --load-extension=$HOME/Development/gemini-openai-bridge/extension \
    https://gemini.google.com/app
  ```
- ID da extensão: `<EXTENSION_ID>` (derivado do path; conferido
  contra o `Preferences` do perfil).
- Manifest do host instalado em
  `~/.vibe/gemini-capture-profile/NativeMessagingHosts/com.vibe.gemini_bridge.json`.
- **Git**: `<repo>/gemini-openai-bridge` é repositório **próprio** (`git init` feito
  depois desta nota; o repo `~/` ignorava tudo com `/*`). Branch `master`, commits em
  inglês por assunto. O repo `~/` continua ignorando tudo — não conte com ele.

---

## 3. O que já está verificado (não repetir)

- `node --test tests/` → **71/71** (`wire.test.js` 24, `api.test.js` 37,
  `image-text.test.js` 10). `node --check` OK em todos os `.js` alterados.
- Host sobe sozinho quando o Chromium inicia, abre `127.0.0.1:8765` e responde
  `/health` — que agora traz `version`, `extension.extensionVersion`, `inflight`,
  `queued`, `queueLimit`, `authRequired` e `drops` (com os contadores da extensão
  embutidos). É o primeiro lugar a olhar quando um cliente não recebe resposta.
- `/v1/models` correto; handshake `hello`+`welcome` com ack; keepalive `ping` a cada 30 s.
- O fluxo HTTP completo já devolveu **200 com texto real** (`conversationId`,
  `responseId`, `candidateId`) — porém atribuído ao turno que o usuário digitou à mão,
  não ao pedido da API. Ver §4 (bug 2).

## 4. Os dois bugs e suas causas-raiz

### Bug 2 — atribuição errada de turno (corrigido nesta sessão)
O `pending` sobrevive 180 s; um turno **alheio** (digitado à mão na aba) era consumido
como resposta do pedido HTTP. Fechado com confirmação estrita: só se consome frame se
`pending.confirmed === true`, e `confirmed` só fica true quando o **corpo do POST de
escrita** contém o nosso prompt (ver bug 1).

### Bug 1 — "a mensagem chega na caixa de texto mas falta enviar" (causa-raiz medida)
Medido ao vivo: `document.execCommand('insertText')` deixa o texto **visível no DOM**
mas **não no modelo do editor**. O app então monta o write POST com o op de contexto
(~2.7 KB) e **sem o texto em protobuf 2.9.1** → o stream abre, nenhum frame chega,
timeout de 180 s. Evidência: dump `/tmp/cap5.json` analisado por `tools/capture/analyze.js`.

Correções de descoberta (evidência, não suposição):
- A instância Quill está em **`rich-textarea.__quill`** — `setText(prompt,'user')`
  escreve o modelo de verdade.
- O botão de enviar **existe**: `aria-label="Enviar mensagem"`. Ele fica **habilitado
  mesmo com o composer vazio** (logo, estado do botão não serve como sinal de "tem
  texto") e vira "parar/interromper" durante a geração.
- A verificação de envio tem de ser **semântica, no fio**: comparar o nosso prompt com
  o que saiu no write POST. DOM mente; a rede não.

## 5. Mudança feita agora — `extension/content-main.js` reescrito

- `composer()` devolve `{ed, quill}` (procura `__quill` até 4 níveis acima do editor).
- `typePrompt()`: 3 estratégias, melhor primeiro — **1)** Quill (`setText('', 'user')` +
  `insertText(getLength()-1, prompt, 'user')`), **2)** `execCommand`, **3)** DOM +
  `InputEvent`. Cada uma **verificada contra o modelo** (`modelText()` lê
  `quill.getText()`), nunca contra o DOM.
- `inspectWriteBody()`: delega para `classifyWrite()` (`extension/lib/gemini-wire.js`), que
  decide a atribuição em **três tiers** — op próprio (`2.9.1`), rascunho no op de contexto
  (`.8.5.1.1.1`, índice do op variável) e, em último caso, o prompt literal no corpo
  decodificado (só com ≥ 12 caracteres e sem outro texto legível). `other` (turno alheio) só
  sobe com **texto legível** — o POST de confirmação do app é neutro (era o M2).
- `armEmptySubmitCheck()`: se o stream abrir sem confirmação, falha com `EMPTY_SUBMIT` — mas
  em **8 s**, re-armando a cada novo GET de stream e cancelando no primeiro caractere de
  texto. Os 2 s anteriores cortavam o retry do próprio app e descartavam resposta real.
- `consume()` só aceita frames do **dono do stream** (`st.owner === pending.requestId`), e o
  texto recebido antes da confirmação fica **retido** (`pending.held`) em vez de ser
  descartado: ao confirmar, é liberado antes da cauda; sem confirmar, sai no fim do turno com
  `attribution: 'late'`.
- `finalize()` desanexa o pedido antes da espera de imagem (`IMAGE_WAIT_MS`), então a espera
  longa não deixa o pedido em voo pegando `BUSY` no próximo turno da fila; `deliveredImages`
  evita entregar a mesma imagem duas vezes.
- `waitForIdle()` **sempre responde uma vez** (antes havia um caminho que respondia nada e
  deixava o cliente esperando o timeout de 180 s).
- Erros nomeados: `INSERT_FAILED`, `SEND_FAILED`, `BUSY`, `EMPTY_SUBMIT`,
  `EMPTY_RESPONSE`, `NO_EDITOR`, `DECODE_ERROR`, `ABORTED`.
- `findSendButton`/`findStopButton` por `aria-label` + visibilidade
  (`offsetParent !== null`), exigindo o botão certo para cada caso.

`node --check` OK no arquivo; os testes (que **não** cobrem o content script — ele roda só
no browser, ver §6) seguem verdes: **71/71** na 0.3.0. Os testes que existem hoje para essa
camada são os de `classifyWrite`, que exercitam a mesma decisão de atribuição sobre corpos
de write reais.

---

## 6. Armadilhas conhecidas (leia antes de depurar)

1. **`LD_LIBRARY_PATH` do AppImage Vibe** quebra node/curl/git lançados por ele. Use
   `env -u LD_LIBRARY_PATH -u LD_PRELOAD`. Sintoma clássico: *todos* os `--check`
   falham e `node -v` sai vazio.
2. **Cache do service worker**: o Chromium serve o SW da extensão de um cache em disco.
   Depois de editar `extension/*.js` é **obrigatório** limpar
   `<perfil>/Default/{Service Worker,Code Cache,Cache}` **ou** clicar Reload em
   `chrome://extensions` antes de relançar. Confirme o código em execução com a sonda
   CDP (ex.: `typeof announceHello` / presença dos novos símbolos), não confie no arquivo.
3. Quirk MV3 confirmado: mensagem postada na porta native **a partir do caminho de
   startup** do service worker é perdida em silêncio → o `hello` só é confiável com
   retry até receber `welcome` (já implementado).
4. Loopback + proxy: sempre `--noproxy 127.0.0.1,localhost`.
5. **Não digitar na aba enquanto o bridge dirige.** O composer é compartilhado; o bridge
   agora detecta e falha (`EMPTY_SUBMIT`) em vez de devolver a resposta de outro prompt.

6. **Armadilha de pgrep/pkill: nunca use `-f` com um padrão que consta na sua própria
   linha de comando** — `pgrep -f 'user-data-dir=…'` casa com o shell que executa o
   comando e o `kill` seguinte mata o próprio script no meio (aconteceu; o estado ficou
   pela metade). Use `pgrep -x chromium` + conferência de `/proc/PID/cmdline`, ou
   processos gerenciados da sessão.
7. **Lançamentos via `nohup` num bash comum morrem entre turnos** — o que sobrevive é
   **processo gerenciado** (`tools.process.start`). O Chromium da captura deve ser
   sempre subido assim; matá-lo é `tools.process.stop`.
8. **Limpar cache do SW com o browser rodando mata o service worker em execução** e
   deixa o host antigo órfão segurando a porta 8765 (o novo host morre de EADDRINUSE
   e `lastSeen` congela). Ordem correta: parar → conferir portas livres → limpar → subir.
9. **`XMLHttpRequest.prototype.send.toString()` não prova que o hook está vivo**: o
   zone.js do app re-embrulha `open`/`send` e chama o nosso wrapper como
   `originalSend`, apagando o nosso texto do `toString()`. Probe comportamental:
   `const x=new XMLHttpRequest(); x.open('GET','/v1/processSession?probe=1'); x.send();`
   → o hook vivo estampa `x.__gb`.

## 7. O que falta fazer (checklist)

> **Status no fim da sessão:** itens 1–6 **FEITOS e verificados** — testes 30/30;
> smoke verde incluindo dois turnos consecutivos (a espera de `tab_busy` resolveu) e
> 404; documentação atualizada (README: decisões + Troubleshooting; `protocol.md` §4
> reescrito com a evidência do Quill e da confirmação no fio). **Resta: item 7
> (skills permanentes) e o acompanhamento do item 8.**

> **Status em 0.3.0:** item 7 também **FEITO** — as três skills existem em
> `~/.vibe/skills/`: `dom-vs-model-editor` (DOM vs modelo do editor),
> `gemini-capture-diagnosis` (captura CDP do canal) e `mv3-bridge-operation`
> (instalar/relançar/depurar o bridge). Item 8 (POST fantasma) foi explicado pela
> auditoria: era tráfego do app sendo atribuído a um pedido alheio. O que resta é a
> **revalidação ao vivo com o código novo** (recarregar a extensão em
> `chrome://extensions` → Reload, matar o host para o browser respawnar o novo, conferir
> `/health` com `extensionVersion` 0.3.0 e `drops` zerado, e rodar `tools/smoke.sh` +
> um pedido de texto e um de imagem pelo Vibe).

1. **Confirmar `content-main.js` carregado** (o write foi feito nesta sessão; já
   revalidado com `node --check`):
   ```bash
   cd <repo>/gemini-openai-bridge
   env -u LD_LIBRARY_PATH -u LD_PRELOAD node --check extension/content-main.js
   env -u LD_LIBRARY_PATH -u LD_PRELOAD node --test tests/        # espera 71/71
   ```
2. **Reiniciar o Chromium limpando o cache do SW** (o processo atual, pid ~337606, foi
   lançado com o código NOVO do content script apenas se relançado; o SW em execução é o
   antigo):
   ```bash
   pkill -f 'gemini-capture-profile' ; sleep 1
   P=$HOME/.vibe/gemini-capture-profile/Default
   rm -rf "$P/Service Worker" "$P/Code Cache" "$P/Cache"
   # relançar com o comando da §2
   ```
3. **Conferir pela sonda CDP** que o worker tem o código novo (a página precisa estar
   aberta; `/tmp/sw-probe.js` e `/tmp/sw-all.js` avaliam expressão no service worker;
   se `/tmp` foi limpo, recriar com `tools/capture/cdp.js`).
4. **Teste real do caminho completo** (exige internet):
   ```bash
   curl -sS --noproxy 127.0.0.1,localhost -H 'Content-Type: application/json' \
     -d '{"model":"gemini-auto","messages":[{"role":"user","content":"diga ok"}]}' \
     http://127.0.0.1:8765/v1/chat/completions
   ```
   No trace do host deve aparecer `-> generate` → `<- started` → `<- delta` → `<- done`,
   **sem tocar na janela**. Se vier `EMPTY_SUBMIT` → a inserção pelo Quill não pegou
   (ver §8-A). Se vier `SEND_FAILED` → o clique não chegou ao app (§8-B).
5. **`sh tools/smoke.sh`** (inclui SSE e `/v1/models`).
6. **Documentar**: quirk do cache do SW, regra "não digitar na aba durante o bridge",
   `EMPTY_SUBMIT`, e em `docs/protocol.md` §4/§6 a evidência de que inserir só no DOM não
   basta (Quill em `rich-textarea.__quill`).
7. **Skills permanentes** (só as realmente reutilizáveis; cada uma com escopo,
   pré-requisitos, passo a passo e critério de validação):
   - (a) captura/diagnóstico do canal Gemini via CDP + `analyze.js`;
   - (b) operar o bridge native-messaging MV3 (instalar, relançar com cache limpo,
     verificar código em execução, smoke);
   - (c) leitura semântica de escrita/validação de envio em apps Angular/Quill
     (DOM vs modelo).
8. **Pendência aberta**: um `POST /v1/chat/completions` "fantasma" (2º POST que eu não
   disparei) apareceu no trace antigo durante o turno de 180 s. Reobservar agora que a
   atribuição é estrita. Não bloqueia.

## 8. Riscos e planos B

- **A. Prompt não entra no modelo mesmo via Quill.** Causas prováveis: a API do Quill
  nessa build difere (`insertText(index, text, 'user')` é Quill 1.x; Quill 2 usa
  `Quill.find(el)` e o mesmo nome de método), ou o `__quill` encontrado é de outro
  componente. Diagnóstico: na sonda CDP, inspecionar
  `document.querySelector('rich-textarea').__quill` — listar métodos
  (`getText`, `setText`, `setContents`, `insertText`) e o resultado de `getText()` após
  a inserção. Plano B: `setContents(new Delta().insert(prompt))`; Plano C: simular
  digitação real (`insertText` por caractere com `beforeinput`/`input`).
- **B. Clique ignorado.** O app pode exigir `mousedown`/`mouseup` reais ou só reagir a
  `Enter` no editor. Já há fallback para `keydown/keypress/keyup` com `keyCode 13`.
  Plano B: `document.execCommand('insertParagraph')`; Plano C: CDP
  `Input.dispatchKeyEvent` pela sonda (sai do escopo MV3, mas serve de diagnóstico).
- **C. Confirmação muito estrita — ACONTECEU, e era o bug principal. FECHADO em 0.3.0.**
  O risco previsto se materializou exatamente como escrito: o app passou a mandar o texto
  em outro caminho e `confirmed` nunca virava true. A diferença é o que acontecia depois —
  o bridge falhava alto e **descartava a resposta**, que era o pior desfecho possível.
  Correção: confirmação em três tiers (`2.9.1` → rascunho no op de contexto →
  literal no corpo decodificado) e, acima de tudo, **o texto deixa de ser descartado**:
  sem confirmação, o turno sai com `attribution: 'late'`. Lição de projeto: um "alarme
  alto" que joga fora trabalho já feito não é segurança, é perda com cara de rigor.
- **E. Um único XHR de stream por turno (suposição).** O dono do stream (`st.owner`) assume
  que o app abre um GET de streaming por turno. Base: o protocolo §1 (sequência de 4
  passos) e o retry do app abrindo um segundo GET. Se um dia um long-poll atravessar dois
  turnos, o sintoma seria um turno sem frames — a mitigação é trocar a marcação por
  "esta XHR já entregou um turno" em vez de "esta XHR pertence a este pedido".
- **F. Envio duplicado (teórico).** O laço de cliques reinsiste a cada 700 ms enquanto não
  há confirmação; a guarda é "só clica se o composer tem texto". Se o app mantiver o texto
  no editor depois de aceitar o envio, existe risco de envio duplo. Nunca observado, e não
  existe teste travando isso.
- **D. Instabilidade do canal não-oficial**: é UI automation sobre uma página privada.
  Qualquer mudança de markup quebra o bridge; por isso todo erro é nomeado e há
  `tools/capture/` para recapturar.
