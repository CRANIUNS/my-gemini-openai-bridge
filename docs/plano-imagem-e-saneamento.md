# Plano — imagem gerada + saneamento de diretrizes internas

> Escrito em **2026-12-15**, antes de implementar (a pedido: entender tudo primeiro,
> documentar, só então codar). Base: medições feitas nesta máquina, não suposições.
>
> ## Status em 2026-12-16 — implementado; falta o teste com o cliente real
>
> - Passos 1–4 e 6 do §6 **feitos**: suíte em **53/53**, `node --check` limpo nos 5 arquivos
>   tocados, `image-text.js` novo (14 testes) cobrindo token, merge e scrubber de stream.
> - **Duas incógnitas do §3 resolvidas por medição** (detalhe em `docs/protocol.md` §5):
>   o token é inalcançável **de dentro da aba** (CSP; controle same-origin prova o
>   instrumento) e **não fica no DOM** — quem tem os bytes é o blob. Segunda incógnita
>   (frames/blocos `<Tag …>`) segue coberta pelo tratamento conservador.
> - **Falha de design encontrada e corrigida no caminho**: em `stream:true` a imagem não
>   chegava ao cliente (o token ia nos deltas e o `done` só emitia `stop`). Agora o host
>   retém a cauda que pode completar um token e emite a imagem como último chunk de conteúdo.
>   Se a captura falhar, o token é **removido** em vez de virar link quebrado.
> - **Espera pela imagem: 90 s** (`IMAGE_WAIT_MS`), só quando o token aparece no texto —
>   medido >87 s num turno real. Alternativa assíncrona (URL previsível + host segurando o
>   `GET` até os bytes existirem) foi considerada e descartada: ver comentário em
>   `content-main.js:finalize`.
> - **Pendente**: passo 5 (teste real no navegador diário + Vibe) e o commit dos assuntos.

## 1. Objetivo

Duas mudanças de escopo v1.1, independentes entre si:

- **A. Imagem gerada utilizável pelo cliente.** Hoje o cliente recebe um link morto.
- **B. Saneamento do texto.** Diretrizes internas do Gemini vazam como texto do modelo.

## 2. Evidência medida (o que sabemos, e como)

| Fato | Como foi medido |
|---|---|
| A resposta traz `http://googleusercontent.com/image_generation_content/16_1151` e esse URL **dá 404** | teste do usuário na aba dele via Vibe; curl no URL |
| A imagem real existe na página como `img[src^="blob:"]` — `blob:https://gemini.google.com/<uuid>`, `1408x768`, `alt=", gerada com IA"`, `class="image loaded"`, dentro de `div.overlay-container` | `tools/capture/probe-image.js` (novo, commit pendente) contra a aba real via CDP |
| **O content script consegue ler os bytes**: desenhar o blob num canvas e exportar funciona — a 1024px, PNG = 138.602 chars base64, **JPEG = 16.719** | mesmo probe (`canvas: {pngB64, jpgB64, scaled}`). Canvas não fica "tainted" (o blob é same-origin) |
| O texto do turno também traz blocos de sistema do Gemini (`<Tag name="Ambient Context" type="system">…`, `Constraint Adherence`, `Grounded Persona`) | colado pelo usuário, vindo de um turno real |
| `<StyleElicitation />` aparecia no texto | teste do usuário; já tratado (commit `f710481`) |

## 3. Incógnitas (e como cada uma será resolvida)

1. **Forma exata do placeholder dentro do texto do canal** (URL crua? link markdown? com
   parâmetros?). Não consegui capturar os frames: o stream é um RPC aberto e o CDP
   recusa `Network.getResponseBody` nele (dump vazio, 78 bytes). Mitigação: o tratamento
   cobre **as duas formas** (URL crua e URL dentro de `(...)`), e se não houver
   placeholder o host **anexa** a imagem ao fim do texto. Nada disso quebra sem a outra.
2. **Quantos frames/blocos `<Tag …>` vêm por turno e se sempre fecham.** Mitigação: o
   remove também trata tag de abertura órfã (remove a marcação, preserva o conteúdo).
3. **Se o cliente renderiza markdown de imagem.** Só o teste real do usuário responde
   (Vibe Desktop não é open source). Se não renderizar, o fallback é o link local, que ao
   menos **funciona** (hoje é 404).

## 4. Desenho

### A. Imagem: bytes saem da aba, viram URL local servida pelo host

```
aba (MAIN)                     service worker        host (Node)              cliente
img[blob:] --canvas--> JPEG/PNG base64
   |  mensagem `done` com { image: {mime, base64} }
   +------------------------------->|  porta native  +--> grava em <tmp>/gemini-bridge-images/<sha16>.<ext>
                                                       +--> troca o placeholder por ![imagem gerada](http://127.0.0.1:8765/v1/images/<sha16>.<ext>)
                                                                                 ↓
                                                                     GET /v1/images/<sha16>.<ext>  (image/jpeg|png|webp, no-store)
```

Decisões e por quê:

| Decisão | Por quê | Alternativas descartadas |
|---|---|---|
| Bytes capturados **na página** (canvas) | O `blob:` só existe no contexto da aba; nem o host nem o cliente podem lê-lo | Adivinhar URL do googleusercontent (é placeholder morto); raspar data URI do DOM |
| **Redimensionar para 1024px** antes de enviar | 1408×768 cru pode estourar o limite de mensagem do native messaging; a 1024 o JPEG ficou em ~17 KB | Enviar cru (frágil); só PNG (138 KB, ainda cabe mas desperdiça 8×) |
| Reencodar em **JPEG q=0.85** quando o PNG passar do teto | Foto/ilustração gerada não precisa de PNG; mantém a mensagem pequena | Sempre PNG; sempre JPEG (perde transparência de graça) |
| **Guardar em disco e servir por URL local** | O cliente só precisa de uma URL que funcione; a URL sobrevive ao turno e a imagem não incha o texto da conversa | data URI no texto (incha o histórico, alguns clientes cortam); só o link do Gemini (404, provado) |
| Nome **content-addressed** (`sha256[:16].ext`) | Mesma imagem = mesmo arquivo (idempotência barata); o nome é validado por regex, então não há traversal | Nome por requestId (duplica bytes); nome livre (risco de path traversal) |
| Endpoint sob as mesmas guardas (`Host` loopback) | Já é o modelo de ameaça do bridge: só loopback, sem auth | Servir de `/v1/files` com auth inexistente |

### B. Saneamento do texto

`GeminiWire.cleanInternalTags` passa a remover, além das tag CamelCase auto-fechadas:

- **blocos**: `<Tag name="…" type="system"> … </Tag>` (não-guloso, multi-linha) — o
  andaime de sistema do app;
- **abertura órfã**: `<Tag name="…" type="system">` sem fechamento (remove a marcação,
  mantém o conteúdo).

Preservado: HTML minúsculo real (`<br>`, `<div>`), conteúdo de código, e as tags que o
próprio modelo escreve em minúsculas.

## 5. Arquivos tocados

| Arquivo | Mudança |
|---|---|
| `extension/content-main.js` | captura do blob (canvas → base64), campos `imageBefore`/`image`, envio no `done`, `finalize()` com espera limitada e o porquê |
| `extension/lib/gemini-wire.js` | `cleanInternalTags` cobre blocos `<Tag …>`; `enhanceImageLinks` deixa o placeholder morto em paz |
| `native-host/image-text.js` | **novo (não estava no plano original)**: token → markdown, remoção do token sem imagem, scrubber de stream |
| `native-host/server.js` | `saveImage`, `mergeImage`, `GET /v1/images/<nome>` com regex de nome, `job.base`, `meta.image`, scrubber no caminho de delta |
| `tests/wire.test.js` | corrige o teste que codificava a expectativa errada (converter placeholder morto) + casos de `<Tag …>` |
| `tests/image-text.test.js` | **novo**: 10 casos de token/merge/scrubber, incluindo token partido entre deltas |
| `tests/api.test.js` | novos: `done` com imagem → texto reescrito e `GET /v1/images/…` devolve bytes; nome inválido → 404; imagem grande → ignorada; streaming sem vazar token; turno só com token → `empty_response` |
| `tools/capture/probe-image.js` | instrumento de observação; modos `--list-buttons`, `--composer`, `--fetch`, `--fetch-status` e linha do tempo |
| `README.md`, `docs/protocol.md` | escopo/limites de imagem, endpoint novo, evidência do blob e do CSP |

## 6. Passos, cada um com critério de validação

1. Corrigir o teste de `enhanceImageLinks` para o comportamento novo → `node --test tests/` volta a 35/35.
2. `cleanInternalTags`: blocos + órfã → testes novos verdes (caso real colado pelo usuário como fixture de texto).
3. Captura de imagem no content script (canvas, teto de 1024px, teto de base64 ~900 KB, falha silenciosa: imagem é enfeite, turno não pode morrer por causa dela) → `node --check`; caminho de canvas já provado pelo probe.
4. Host: reescrita do placeholder + endpoint + guardas → testes de API verdes; `curl` no `/v1/images/<nome>` de um arquivo de teste devolve `Content-Type` e bytes corretos; nome com `../` → 404.
5. Verificação real no navegador do usuário: recarregar extensão + aba, pedir imagem, conferir `x_bridge.image` e o markdown apontando para `127.0.0.1:8765/v1/images/…` (o teste do Vibe mostra se renderiza).
6. Documentação: README (feature, limites, endpoint, erro), `protocol.md` (blob + placeholder morto), `ESTADO.md` (estado e o que ficou em aberto).
7. Commit único por assunto.

## 7. Riscos e plano B

- **JPEG em vez do PNG original** (qualidade): aceitável para visualização; se o usuário
  quiser o original, o teto de base64 permite PNG a 1024px (138 KB) — é uma constante.
- **Imagem perdida se o diretório for tmpfs** (some no reboot): documentado no README; a URL
  responde 404 depois, com mensagem explícita.
- **Vazamento de diretriz que não é `<Tag …>`**: o saneamento é conservador de propósito;
  qualquer forma nova entra como caso de teste quando aparecer (a fixture vem do usuário).
- **Cliente que não renderiza markdown de imagem**: o link continua clicável e válido —
  melhora estrita em relação ao 404 de hoje.

## 8. Estado do repositório ao escrever este plano

- `HEAD` = `44cd523`; **3 arquivos modificados não commitados** (início do item 4 do plano
  no `server.js`, guarda no wire, constantes no content script). Nada disso está ativo: o
  encanamento do host é código morto até o content script enviar imagem.
- 1 teste falhando de propósito: `enhanceImageLinks: converte URL do googleusercontent`
  assertava converter um placeholder morto — expectativa errada, corrigida no passo 1.
