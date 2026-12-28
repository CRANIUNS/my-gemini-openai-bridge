# AGENTS.md — Guia para Agentes de Código

Este arquivo reúne o contexto, as invariantes e os comandos essenciais para qualquer agente que trabalhe no `gemini-openai-bridge`.

## 1. Visão Geral e Arquitetura

O projeto expõe uma sessão autenticada de `gemini.google.com/app` como uma API local compatível com OpenAI (`127.0.0.1:8765`), usando uma extensão Chrome Manifest V3 + Native Messaging host em Node.js. **Não há chave de API nem SDK do Google.**

Fluxo de dados:

```text
Cliente HTTP (curl, OpenAI SDK, agente)
  -> native-host/host.js (stdio framing 4-byte LE + JSON)
  -> native-host/server.js (HTTP + fila FIFO + /health + /v1/images/*)
  -> extension/background.js (service worker: porta nativa, roteamento de abas, allowlist)
  -> extension/content-isolated.js (mundo ISOLATED: relé + nonce)
  -> extension/content-main.js (mundo MAIN: Quill composer + hook XHR em processSession)
  -> extension/lib/gemini-wire.js (parser UMD de framing e protobuf)
```

### Mapa de arquivos

| Caminho | Papel |
|---|---|
| `package.json` | Versão do host, engines (`node >=18.17`), scripts (`test`, `install-host`, `smoke`). |
| `extension/manifest.json` | MV3; `minimum_chrome_version: 116`; declara os mundos `MAIN` e `ISOLATED`. |
| `extension/background.js` | Porta `com.vibe.gemini_bridge`, handshake `hello`/`welcome` com retry, keepalive via `chrome.alarms`, seleção sticky de aba, `projectTurnMessage`, contadores `stats`. |
| `extension/content-isolated.js` | Relé `window.postMessage` ↔ `chrome.runtime.sendMessage` com `nonce`. |
| `extension/content-main.js` | Injeta prompt via Quill (`rich-textarea.__quill`), confirma envio no fio (`classifyWrite`), consome stream XHR, captura imagem gerada via canvas (`blob:`). |
| `extension/lib/gemini-wire.js` | **Único** parser do canal (UMD: roda no browser e em Node/testes). |
| `native-host/host.js` | Processo iniciado pelo Chromium; cola stdio native-messaging em `server.js` + log rotacionado. |
| `native-host/server.js` | HTTP OpenAI-compatible, fila serial FIFO (1 em voo + 8), guardas de loopback, auth opcional, imagens e integração WIP de `tool-shim`. |
| `native-host/image-text.js` | Remove/substitui token morto `image_generation_content/` e retém cauda ambígua em streaming. |
| `native-host/native-messaging.js` | `encode()` e `Decoder` incremental (4-byte LE + JSON). |
| `native-host/install.js` | Deriva/valida extension ID, gera `native-host/run-host.sh` (gitignored) e grava manifests `NativeMessagingHosts`. |
| `native-host/tool-shim.js` | *(WIP não commitado)* Protocolo textual estrito de tool calling + validação JSON Schema. |
| `tests/` | `wire.test.js`, `image-text.test.js`, `api.test.js`, `tool-shim.test.js` *(WIP)* e `fixtures/` reais. |
| `tools/smoke.sh` | Verificação ponta a ponta via `curl` contra o bridge em execução. |
| `tools/capture/` | Utilitários CDP (`cdp.js`, `observer.js`, `analyze.js`, `probe-image.js`). |
| `docs/` | `protocol.md`, `recaptura.md`, `ESTADO.md`, `plano-imagem-e-saneamento.md`, `relatorio-captura-original.md`. |

## 2. Invariantes Obrigatórias (Não Quebrar)

1. **Zero dependências externas.** Não existe `node_modules`. Use apenas built-ins `node:*` e JavaScript vanilla compatível com Node `>=18.17` (CommonJS no host/testes) e Chromium MV3.
2. **Parser único.** `extension/lib/gemini-wire.js` é a única implementação de framing/protobuf/normalização/classificação de escrita. Não duplique lógica de parsing em `content-main.js` ou no host.
3. **Protocolo guiado por evidência.** Nunca "adivinhe" caminhos protobuf ou payloads do Gemini. Quando o canal mudar, recapture (`docs/recaptura.md` ou `reverse-api-engineer`), atualize `tests/fixtures/` e `tests/wire.test.js` **antes** de alterar o código.
4. **Atribuição ≠ Entrega.** Texto de resposta que já chegou da aba nunca deve ser descartado em silêncio (`attribution: 'wire' | 'late'`). Todo descarte legítimo (id desconhecido, aba errada, formato inválido) deve ser contado em `/health.drops` e logado.
5. **Reserva antes do dispatch.** Em `extension/background.js`, registre `active.set(requestId, ...)` **antes** de chamar `chrome.tabs.sendMessage(...)` (a aba pode responder no mesmo tick).
6. **Allowlist na fronteira página → host.** Mensagens vindas do content script são dados controlados pela página. Sempre projete/limite os campos em `projectTurnMessage()` antes de enviar ao host.
7. **DOM vs Modelo do editor.** No Gemini web, `execCommand('insertText')` altera o DOM mas pode deixar o modelo do Quill vazio. Sempre insira via `rich-textarea.__quill` quando disponível e confirme o envio semanticamente no fio (`GeminiWire.classifyWrite`).
8. **`stdout` do host é protocolo.** `native-host/host.js`, `run-host.sh` e `~/.config/gemini-openai-bridge/env` **nunca** podem imprimir texto livre em `stdout` (ele transporta frames 4-byte LE + JSON). Diagnósticos vão para `stderr` e `~/.cache/gemini-openai-bridge/host.log`.
9. **Versão sincronizada.** Sempre mantenha `version` idêntica em `package.json` e `extension/manifest.json` (exposta em `/health`).
10. **Padrão de testes.** Use exclusivamente `node:test` + `node:assert`. Não escreva runners manuais com `process.exit(1)`. Em `tests/api.test.js` (e novos testes HTTP), garanta cleanup de listeners e requisições pendentes (`t.after` ou `after` no topo do módulo, nunca registrado dentro de um `test()`).

## 3. Comandos Essenciais

Quando invocado de dentro de um runtime empacotado (ex.: AppImage do Vibe), prefixe comandos Node/curl/git com `env -u LD_LIBRARY_PATH -u LD_PRELOAD`.

```sh
# Testes unitários (sem navegador)
node --test tests/*.test.js
node --test tests/wire.test.js tests/image-text.test.js

# Checagem de sintaxe
for f in extension/*.js extension/lib/*.js native-host/*.js tests/*.js tools/capture/*.js; do
  node --check "$f" || exit 1
done

# Inspeção de instalação do native host (não escreve arquivos)
node native-host/install.js --json --dry-run

# Verificação de estado ao vivo (proxy global costuma existir neste ambiente)
curl --noproxy 127.0.0.1,localhost -sS http://127.0.0.1:8765/health

# Smoke test ponta a ponta (exige Chromium aberto com extensão + aba logada)
sh tools/smoke.sh
```

Configuração opcional do host (sobrevive a reinstalações; **não** edite `native-host/run-host.sh`, pois ele é regenerado):

```sh
# ~/.config/gemini-openai-bridge/env
GEMINI_BRIDGE_TOKEN=uma-senha-longa
# GEMINI_BRIDGE_PORT=8765
# GEMINI_BRIDGE_LOG=0
```

## 4. Armadilhas Conhecidas (Gotchas)

- **Cache do Service Worker / Reload da extensão:** o Chromium pode manter código antigo em cache. **Nunca** limpe `<perfil>/Default/{Service Worker,Code Cache,Cache}` com o navegador aberto — isso deixa o host antigo órfão segurando a porta `8765`. Ordem segura: parar navegador → confirmar porta livre → limpar cache → subir novamente. Após `Reload` em `chrome://extensions`, recarregue também a aba do Gemini, pois o guard `window.__geminiBridgeMain` impede reinjeção de `content-main.js` no mesmo documento.
- **`zone.js` envolve XHR:** `XMLHttpRequest.prototype.send.toString()` não prova que o hook da extensão está ativo. Teste por comportamento (`x.__gb`).
- **Proxy global:** sempre passe `--noproxy 127.0.0.1,localhost` no `curl` para loopback.
- **`pgrep -f` / `pkill -f`:** nunca use um padrão que apareça na própria linha de comando (mata o próprio shell). Use `pgrep -x chromium` e confira `/proc/PID/cmdline`.
- **Conflito de aba:** não digite manualmente na aba do Gemini enquanto houver turno em voo (gera `FOREIGN_TURN` / HTTP `409`).
- **Ordem de diagnóstico para respostas perdidas:**
  1. `GET /health` → conferir `version`, `extension.extensionVersion`, `drops.timedOutTurns`, `drops.droppedUnknownRequest` e `drops.extension.unsolicitedTurns`.
  2. `~/.cache/gemini-openai-bridge/host.log` → procurar `drop:`, `turn: failed with`, `delivered with weak attribution`.
  3. `tools/capture/` → observar o tráfego real da aba.

## 5. Segurança e Privacidade

- Mantenha ativos todos os guardas de `native-host/server.js`: peer loopback, `Host` loopback (anti-DNS rebinding), recusa de `Origin` de páginas web, `415` para `Content-Type` não-JSON em `POST`, e comparação constante (`crypto.timingSafeEqual`) para `GEMINI_BRIDGE_TOKEN`.
- **Nunca** commite arquivos HAR, cookies, tokens, chaves de sessão, `native-host/run-host.sh` ou dados pessoais vindos de capturas reais (ex.: localização/grounding).
- **Não** grave conteúdo de prompts ou respostas do usuário/assistente em `host.log` (`describe()` em `native-host/host.js` grava apenas `len=` e `attr=`).

## 6. `tools/capture/` vs `reverse-api-engineer`

- Use **`tools/capture/` (CDP)** para inspecionar e depurar o fluxo já mapeado: framing `<len>\n<payload>`, blobs protobuf de `processSession`, estado do Quill e captura `blob:` de imagens. (Funciona diretamente com `ungoogled-chromium --remote-debugging-port=9222`; `analyze.js` já lê `c.d || c.text` e `cdp.js` já tenta Quill antes de `execCommand`.)
- Use **`reverse-api-engineer` (`rae`)** para mapear **novos** endpoints privados ainda não conhecidos — por exemplo: troca real de modelo, criação/troca/deleção de conversas (isolamento de sessão), upload de anexos/imagens e RPC estruturado de cota (`VxUbXb`). Como o ambiente usa **`ungoogled-chromium`**, prefira o modo `manual` do `rae` (ou `chrome-mcp` apenas quando disponível no navegador do usuário, sempre pedindo confirmação antes de conectar), respeitando os limites de não commitar/colar HARs.

## 7. Estado Atual do Workspace

- Os bugs P0/P1 do WIP `tool-shim` em `native-host/server.js`, `native-host/tool-shim.js` e `tests/tool-shim.test.js` foram corrigidos, assim como o bug latente de `attribution: 'late'` em SSE e o hang do `afterAll` em `tests/api.test.js`.
- Invariante de streaming SSE em `native-host/server.js`:
  - Nunca re-emita `job.deltas.join('')` em `job.resolve()` se os deltas já foram transmitidos em tempo real durante o turno (duplica texto e vaza tokens de imagem).
  - Quando `content-main.js` entrega `attribution: 'late'` (nenhum `delta` enviado antes do `done`), o caminho `stream: true` precisa emitir `outcome.text` antes do `finish_reason: 'stop'`.
  - Qualquer erro lançado por `parseToolResponse()` dentro de `job.resolve()` precisa virar `finishWithError(...)`, nunca ser engolido pelo `catch` de `settle()`.
