# Gemini OpenAI Bridge

![Version](https://img.shields.io/badge/version-0.3.0-blue)
![Status](https://img.shields.io/badge/status-archived%20%2F%20educational-orange)
![Tests](https://img.shields.io/badge/tests-113%2F113%20passing-brightgreen)
![License](https://img.shields.io/badge/license-MIT-green)
![Dependencies](https://img.shields.io/badge/dependencies-zero-informational)
![Node](https://img.shields.io/badge/node-%3E%3D18.17-339933)

> **⚠️ Projeto arquivado (estudo técnico / portfólio público).**  
> Este projeto foi encerrado deliberadamente porque automatizar a interface web de consumidor (`gemini.google.com/app`) e fazer engenharia reversa de seus protocolos internos conflita com os [Termos de Serviço do Google](https://policies.google.com/terms) e pode colocar contas pessoais em risco de restrição.  
> **Use a alternativa oficial OpenAI-compatible do Google AI Studio:** `https://generativelanguage.googleapis.com/v1beta/openai/` (com camada gratuita oficial em [aistudio.google.com](https://aistudio.google.com/)).

Bridge experimental (extensão Chromium MV3 + Native Messaging host em Node.js sem dependências externas) que expôs uma sessão web de `gemini.google.com/app` como API local compatível com OpenAI (`127.0.0.1:8765`). Mantido como **registro de engenharia, lições aprendidas e skills/ferramentas reutilizáveis**.

---

## 📚 Índice

- [Lições Aprendidas & Skills Reutilizáveis](#-lições-aprendidas--skills-reutilizáveis)
- [Quick Start (Histórico / Estudo Local)](#-quick-start-histórico--estudo-local)
- [Uso e Endpoints](#-uso-e-endpoints)
- [Features](#-features)
- [Architecture](#-architecture)
- [Project Structure](#-project-structure)
- [Development & Testing](#-development--testing)
- [Threat Model & Privacidade](#-threat-model--privacidade)
- [Troubleshooting](#-troubleshooting)
- [Escopo e Limites](#-escopo-e-limites)
- [Créditos](#-créditos)
- [Licença](#-licença)

---

## 🧰 Lições Aprendidas & Skills Reutilizáveis

Os problemas reais enfrentados neste projeto foram destilados em **duas skills reutilizáveis** (com CLIs Node zero-dependências) dentro de `.agents/skills/`:

| Skill / Ferramenta | Problemas que resolve | Como executar |
|---|---|---|
| [`openai-sse-compat-checker`](.agents/skills/openai-sse-compat-checker/SKILL.md) | Valida `/v1/models`, `404`/`405`/`415`, sync, SSE (`role`, ausência de duplicação de deltas, `finish_reason`, `[DONE]`) e `tool_calls` (`type: "function"`, JSON válido em `arguments`). | `node .agents/skills/openai-sse-compat-checker/scripts/check_sse_contract.js --base http://127.0.0.1:8765 --with-tools` |
| [`mv3-native-host-doctor`](.agents/skills/mv3-native-host-doctor/SKILL.md) | Diagnostica `LD_LIBRARY_PATH`/`LD_PRELOAD` (AppImage), proxy global sem `NO_PROXY`, manifests `NativeMessagingHosts` (Chromium, Ungoogled Chromium Flatpak, Chrome, Brave, Edge), `allowed_origins` e `/health`. | `node .agents/skills/mv3-native-host-doctor/scripts/doctor.js --host com.vibe.gemini_bridge --extension-dir ./extension --check-health` |

Principais lições técnicas preservadas neste repositório (detalhes em [`AGENTS.md`](AGENTS.md) e [`docs/ESTADO.md`](docs/ESTADO.md)):

1. **Atribuição ≠ entrega:** em automações de canal assíncrono, descartar silenciosamente texto já recebido por incerteza de atribuição perde respostas. Todo descarte precisa ser contado (`/health.drops`).
2. **DOM ≠ modelo do editor:** em editores Quill (`rich-textarea.__quill`), `execCommand('insertText')` altera o DOM sem atualizar o modelo; a confirmação precisa ser semântica no fio (`classifyWrite`).
3. **Invariante SSE:** nunca re-emitir `deltas.join('')` após streaming parcial; sempre cobrir entrega tardia (`attribution: 'late'`); nunca engolir exceções de parsing dentro de `settle()`.
4. **Native Messaging & `stdout`:** qualquer texto livre em `stdout` corrompe o protocolo 4-byte LE + JSON; logs devem conter apenas metadados (`len=`, `attr=`), nunca conteúdo de mensagens.
5. **Reaproveitamento de testes:** usar `node:test` + `after()` no topo do módulo (nunca registrado dentro de um `test()`) evita hangs em falhas.

---

## 🚀 Quick Start (Histórico / Estudo Local)

> Apenas para referência técnica ou execução dos testes unitários **sem navegador**. Não recomendado usar contra uma conta Google real.

### Pré-requisitos

- **Node.js ≥ 18.17** (zero `node_modules`: usa apenas built-ins `node:*`);
- **Chromium / Ungoogled Chromium ≥ 116** (MV3) apenas para o modo histórico completo;
- `curl` (opcional, para `tools/smoke.sh`).

### Testes sem navegador (recomendado)

```sh
git clone https://github.com/CRANIUNS/my-gemini-openai-bridge.git
cd my-gemini-openai-bridge

node --test tests/*.test.js
# 113/113 testes em ~0.8s (wire, image-text, tool-shim, background VM mocks, HTTP/SSE API)

for f in extension/*.js extension/lib/*.js native-host/*.js tests/*.js tools/capture/*.js .agents/skills/*/scripts/*.js; do
  node --check "$f" || exit 1
done
```

### Instalação / Desinstalação do Native Host

```sh
# Inspeção (não escreve nada)
node native-host/install.js --json --dry-run

# Registrar (também grava GEMINI_BRIDGE_EXTENSION_ID no launcher run-host.sh)
node native-host/install.js

# Remover manifests registrados nos navegadores detectados
node native-host/install.js --uninstall
```

> Em runtimes empacotados (ex.: AppImage), prefixe comandos com `env -u LD_LIBRARY_PATH -u LD_PRELOAD`.

---

## 📖 Uso e Endpoints

### Endpoints expostos

| Método | Rota | Função |
|---|---|---|
| `GET` | `/v1/models` | Lista `gemini-auto` (`created` estável por boot). |
| `POST` | `/v1/chat/completions` | Chat sync e SSE (`stream: true`, `[DONE]`, `stream_options.include_usage`). |
| `GET` | `/v1/images/<sha16>.<ext>` | Serve imagens geradas (`png`/`jpg`/`webp`, validação estrita contra path traversal). |
| `GET` | `/health` | Estado da extensão, versões (host + extensão), fila e contadores `drops`. |

### Exemplos cURL

```sh
# Chat simples
curl --noproxy 127.0.0.1,localhost -sS http://127.0.0.1:8765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-auto","messages":[{"role":"system","content":"Seja conciso."},{"role":"user","content":"Explique idempotência em uma frase"}]}'

# Streaming SSE
curl --noproxy 127.0.0.1,localhost -sS -N http://127.0.0.1:8765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-auto","stream":true,"messages":[{"role":"user","content":"Conte até 5"}]}'

# Structured Output (JSON Schema)
curl --noproxy 127.0.0.1,localhost -sS http://127.0.0.1:8765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-auto","response_format":{"type":"json_schema","json_schema":{"name":"answer","schema":{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}},"additionalProperties":false}}},"messages":[{"role":"user","content":"Responda ok como true"}]}'
```

### SDK Python (OpenAI)

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8765/v1", api_key="not-needed")
resp = client.chat.completions.create(
    model="gemini-auto",
    messages=[{"role": "user", "content": "diga apenas ok"}],
)
print(resp.choices[0].message.content)
```

> Para uso real e dentro dos Termos de Serviço, troque `base_url` para `https://generativelanguage.googleapis.com/v1beta/openai/` e use uma chave oficial do Google AI Studio.

### Códigos de Erro (formato OpenAI)

| HTTP | `code` | Quando ocorre |
|---|---|---|
| `400` | `invalid_request` / `invalid_json` | JSON inválido, `messages` vazio, prompt > `maxPromptChars` (200k), `tool_choice`/`response_format` inválido. |
| `401` | `invalid_api_key` | `GEMINI_BRIDGE_TOKEN` configurado e ausente/incorreto (`?token=` aceito **somente** em `/v1/images/*`). |
| `403` | `host_not_allowed` / `origin_not_allowed` / `peer_not_allowed` | `Host` não-loopback (DNS rebinding), `Origin` não autorizado (ou fora de `GEMINI_BRIDGE_EXTENSION_ID`), peer não-loopback. |
| `404` | `model_not_found` / `not_found` | Modelo desconhecido / rota ou imagem inexistente. |
| `405` | `method_not_allowed` | Método HTTP inválido (com header `Allow`). |
| `409` | `tab_conflict` | Write POST comprovou envio manual simultâneo na aba (`FOREIGN_TURN`). |
| `413` | `body_too_large` | Corpo da requisição > 1 MiB. |
| `415` | `unsupported_media_type` | `Content-Type` presente e diferente de `application/json` em `POST`. |
| `429` | `queue_full` | Fila cheia (1 em voo + 8 aguardando), com `Retry-After`. |
| `502` | `empty_response`, `ui_failed`, `ui_unavailable`, `protocol_error`, `tab_busy`, `tab_closed`, `invalid_tool_call`, `invalid_structured_output`, `response_too_large` | Falha na aba, resposta vazia ou saída que violou o schema estrito de tool/JSON. |
| `503` | `bridge_unavailable` | Extensão desconectada ou sem aba utilizável. |
| `504` | `upstream_timeout` | Timeout de 180 s (envia `abort` para a aba e incrementa `drops.timedOutTurns`). |

---

## ✨ Features

- ✅ `/v1/models` e `/v1/chat/completions` (sync + SSE com `[DONE]` e `include_usage`);
- ✅ **Fase 0 OpenAI (sem depender de novas capturas):**
  - `system` / `developer` prompt injetado 1× por conversa e deduplicado por `(conversationId, systemSignature)`;
  - Tool calling opt-in via protocolo textual estrito (`<tool_call>{...}</tool_call>`), com `tools`, `role: "tool"`, `tool_choice` (`"none"`, `"auto"`, `"required"`, `{type:"function", function:{name}}`), JSON compacto e deduplicação de schemas por conversa;
  - `response_format` (`"text"`, `"json_object"`, `"json_schema"`) validado em sync e SSE sem travar conexões;
- ✅ Imagens geradas capturadas via canvas (`blob:`), armazenadas em disco com nome content-addressed (`sha256[:16].<ext>`) e poda LRU (`maxImageFiles: 100`);
- ✅ Scrubber de streaming para tokens de imagem (`http://`, `https://` e subdomínios) e diretrizes internas (`<Tag ...>...</Tag>`, `<StyleElicitation />`);
- ✅ Fila FIFO serial, aborto real ao desconectar cliente e janela `EMPTY_SUBMIT_GRACE_MS = 15000`;
- ✅ Contadores de descarte em `/health.drops` (incluindo rastreamento de respostas tardias pós-`EMPTY_SUBMIT`);
- ✅ Suíte unitária completa (`113/113`) cobrindo parser, scrubber de imagem, tool-shim, API HTTP/SSE e `extension/background.js` (via `node:vm`);
- ⛔ **Fora de escopo / encerrado:** seleção real de modelo, isolamento multi-conversa, upload de anexos e cota estruturada (`VxUbXb`) — interrompidos para respeitar os Termos de Serviço do Google.

---

## 🧠 Architecture

```text
Cliente HTTP (curl / OpenAI SDK / agente)
        │  HTTP + SSE  127.0.0.1:8765
        ▼
native-host/host.js               (stdio framing 4-byte LE + JSON + host.log rotacionado)
        │
native-host/server.js             (HTTP, fila FIFO, guardas, auth opcional, LRU de imagens)
   ├── native-host/image-text.js  (token morto → markdown; scrubber http/https/subdomínio)
   └── native-host/tool-shim.js   (system, tools, tool_choice, response_format, JSON Schema)
        │
extension/background.js           (MV3 SW: native port, backoff 2s→30s, allowlist, stats)
        │  chrome.tabs.sendMessage
        ▼
extension/content-isolated.js     (ISOLATED: relé + nonce)
        │  window.postMessage
        ▼
extension/content-main.js         (MAIN: Quill composer + XHR hook + canvas blob + tagScrub)
        └── extension/lib/gemini-wire.js  (parser UMD único de framing/protobuf/tags)
```

### Decisões de design

| Decisão | Racional |
|---|---|
| Native Messaging (não WebSocket) | MV3 não abre porta TCP; o host nasce/morre com o navegador e é autenticado por `allowed_origins`. |
| Parser UMD único (`gemini-wire.js`) | Uma só implementação para browser e `node --test`, ancorada em fixtures reais. |
| Reserva `active.set()` antes do dispatch | Evita perder respostas síncronas da aba no mesmo tick de `chrome.tabs.sendMessage`. |
| Allowlist `projectTurnMessage()` | Dados vindos do content script são controlados pela página; nada cruza para o host. |
| Zero dependências externas | Sem `node_modules`: apenas `node:*` e JS vanilla (Node ≥ 18.17). |

---

## 📁 Project Structure

```text
my-gemini-openai-bridge/
├── .agents/skills/
│   ├── openai-sse-compat-checker/  # Skill + CLI check_sse_contract.js + pitfalls.md
│   └── mv3-native-host-doctor/     # Skill + CLI doctor.js + gotchas.md
├── extension/                      # MV3: manifest, SW, content scripts, lib UMD
│   └── lib/gemini-wire.js
├── native-host/                    # Host stdio, servidor HTTP, image-text, tool-shim, install
├── tests/                          # 113 testes node:test (api, wire, image-text, tool-shim, extension)
│   └── fixtures/                   # Capturas de stream sanitizadas
├── tools/                          # smoke.sh e utilitários CDP (tools/capture/)
├── docs/                           # protocol.md, ESTADO.md, recaptura.md, planos e relatórios
├── .env.example                    # Template das variáveis de ambiente do host
├── AGENTS.md                       # Guia de invariantes e contexto para agentes de código
├── LICENSE                         # Licença MIT
└── README.md
```

---

## 🛠️ Development & Testing

```sh
# Suíte completa (113 testes, sem navegador)
npm test
# ou: node --test tests/*.test.js

# Checagem de sintaxe em todo o projeto e nas skills
for f in extension/*.js extension/lib/*.js native-host/*.js tests/*.js tools/capture/*.js .agents/skills/*/scripts/*.js; do
  node --check "$f" || exit 1
done

# Smoke test ponta a ponta (quando aplicável)
sh tools/smoke.sh

# Diagnóstico de instalação e ambiente
node .agents/skills/mv3-native-host-doctor/scripts/doctor.js --host com.vibe.gemini_bridge --extension-dir ./extension
```

### Variáveis de ambiente do host (`~/.config/gemini-openai-bridge/env`)

| Variável | Efeito |
|---|---|
| `GEMINI_BRIDGE_PORT` | Porta loopback (padrão `8765`). |
| `GEMINI_BRIDGE_TOKEN` | Exige `Authorization: Bearer <token>` em `/v1/*` (`?token=` só em `/v1/images/*`). |
| `GEMINI_BRIDGE_LOG` | Caminho do log; `0`/`off` desliga; padrão `~/.cache/gemini-openai-bridge/host.log`. |
| `GEMINI_BRIDGE_IMAGE_DIR` | Diretório das imagens geradas (padrão `<tmpdir>/gemini-bridge-images`; poda LRU em `100` arquivos). |
| `GEMINI_BRIDGE_EXTENSION_ID` | ID exato permitido em `Origin: chrome-extension://<id>` (gravado automaticamente por `install.js`). |
| `GEMINI_BRIDGE_USER_DATA_DIR` | (Somente `install.js`) Perfil customizado para localizar `Preferences` / `NativeMessagingHosts`. |

---

## 🔒 Threat Model & Privacidade

- Escuta exclusivamente em `127.0.0.1`, recusando peer não-loopback, `Host` não-loopback (DNS rebinding), `Origin` de páginas web (e de outras extensões quando `GEMINI_BRIDGE_EXTENSION_ID` está configurado) e `POST` com `Content-Type` ≠ `application/json` (`415`).
- `GEMINI_BRIDGE_TOKEN` opcional comparado em tempo constante (`crypto.timingSafeEqual`).
- `host.log` (1 MiB + 1 rotação) registra apenas eventos, ids, tamanhos (`len=`) e atribuição (`attr=`) — **não** grava conteúdo de prompts/respostas.
- `tool-shim.js` aplica `MAX_SCHEMA_DEPTH = 32` e `MAX_PATTERN_LENGTH = 256` com `try/catch` para regex inválida.
- `docs/relatorio-captura-original.md` teve localização pessoal e chave capturada redigidas, e os blobs protobuf de `tests/fixtures/` tiveram o campo de localização de grounding substituído por valor fictício de mesmo tamanho. Este repositório independente inicia com histórico Git inteiramente novo (o repositório privado original permanece intacto e privado).

---

## ❓ Troubleshooting

1. Rode primeiro:
   ```sh
   node .agents/skills/mv3-native-host-doctor/scripts/doctor.js --check-health
   ```
2. Confira `/health` (`version`, `extension.extensionVersion`, `drops.timedOutTurns`, `drops.extension.unsolicitedTurns`).
3. Leia `~/.cache/gemini-openai-bridge/host.log`.
4. Consulte [`.agents/skills/mv3-native-host-doctor/references/gotchas.md`](.agents/skills/mv3-native-host-doctor/references/gotchas.md) e [`.agents/skills/openai-sse-compat-checker/references/pitfalls.md`](.agents/skills/openai-sse-compat-checker/references/pitfalls.md).

---

## 🧭 Escopo e Limites

- Projeto **arquivado** para fins de aprendizado — sem suporte contínuo.
- Não implementa seleção real de modelos, isolamento nativo de múltiplas conversas simultâneas, upload de anexos, `temperature`/`top_p`/`max_tokens`, contagem exata de tokens nem `/v1/embeddings` ou `/v1/audio/*`.
- Tool calling e structured outputs são baseados em prompt estrito com validação JSON Schema (não nativos).

---

## 🙏 Créditos

- Investigação inicial do protocolo documentada em [`docs/protocol.md`](docs/protocol.md) e [`docs/relatorio-captura-original.md`](docs/relatorio-captura-original.md).
- Contrato HTTP/SSE inspirado na especificação da [OpenAI API](https://platform.openai.com/docs/api-reference/chat).

---

## 📄 Licença

Este projeto é distribuído sob a licença **MIT**. Veja o arquivo [LICENSE](LICENSE) para mais detalhes.
