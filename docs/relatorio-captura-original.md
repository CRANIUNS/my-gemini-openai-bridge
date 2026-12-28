# Gemini web — protocolo de chat CONFIRMADO (captura #2, observador in-page)

Fonte: observador `XMLHttpRequest`/`fetch` injetado via CDP (Runtime.evaluate) na aba logada.
Artefatos: `cap2.json` (1º turno, "diga apenas: ok"), `cap3.json` (com o retry + resposta),
`cap4.json` (3º turno bloqueado por cota), `cap3-frames.txt` (frames decodificados), `cdp.js`, `observer.js`.

## Fluxo completo de um turno (evidência direta)

1. **Handshake** `POST https://geminiweb-pa.clients6.google.com/v1/processSession?VER=8&RID=<int>&CVER=22&X-HTTP-Session-Id=gsessionid`
   body `count=0` → resp `51\n[[0,["c","<SID>","",8,15,30000]]]` (SID + heartbeat 30 s).
2. **Envio (2 ops num só POST)** `POST .../v1/processSession?VER=8&gsessionid=<gs>`
   body `count=2&ofs=0&req0___data__=<b64(&req0)>&req1___data__=<b64(op texto)>`
   - op0 (contexto/turno), protobuf:
     `#1{ #1{1:1, 2:"<contexto cf41b0e0dd7d53e5>", 3:"pt", 4:"<UUID do request>", 5:{1:1,5:1}}, 2:0, 8:{5:{1:<blob opaco ~1.7-3 KB>, 4:1}} }`
   - op1 (texto do usuário): `#2{1:1, 9:{1:"<prompt>"}}` (ex. `EhUIAUoRCg9kaWdhIGFwZW5hczogb2s=` = "diga apenas: ok")
   → resp `8\n[0,0,7]` (ou `[1,1,7]`).
3. **Leitura (stream)** `GET .../v1/processSession?gsessionid=<gs>&VER=8&RID=rpc&SID=<sid>&AID=0&CI=0&TYPE=xmlhttp&zx=<rand>&t=1`
   `content-type: text/plain`, gzip, transfer-encoding → resposta **em frames**:
   ```
   <lenIncluindoLF>\n<JSON><LF>
   JSON = [[<seq>,["<base64 protobuf>"]]]
   ```
   seq: 1 (vazio), 2 (ack/sessão), 3 (atribui `r_<responseId>` + token de continuação),
   4 (turno: `c_<conv>`, `r_<resp>`, `rc_<candidate>`, modelo, locale), 5..n (turno com texto), n+1 (fim vazio).
4. **Commit** `POST .../v1/processSession?VER=8&gsessionid=<gs>` body `count=1&ofs=2&req0___data__=IgIIAQ==` (`#4{1:1}`).

## Caminho do texto da resposta (verificado com "ok")

Dentro do blob base64 do frame, no protobuf:

```
2:{ 7:{ 1:{ 4:{ 4:{
   2:{ 1:"c_<convId>", 2:"r_<responseId>" },
   5:{ 1:"rc_<candidateId>", 2:{ 1:"<TEXTO DA RESPOSTA>" }, 9:{1:<estado>}, 10:"en", ... },
   6:{ 1:"<grounding: '<localizacao-redigida>'>" },
   ...
} } } } }
```
- texto: `2.7.1.4.4.5.2.1`
- candidate id: `2.7.1.4.4.5.1`
- conv/resp: `2.7.1.4.4.2.1` / `2.7.1.4.4.2.2`
- no turno "ok": frames seq 5, 6, 7 trouxeram o **mesmo texto completo** `"ok"` (candidato `rc_bb5b609fae38d0e4`),
  com blob de 3666, 3666, 3729 B ⇒ **sem evidência de delta acumulativo**; parece *snapshot* do turno.
  Delta vs snapshot continua **NÃO verificado** (resposta de 2 caracteres).
- `seq=4` com blob grande = esqueleto do turno **sem** texto (resposta vazia) — foi o que aconteceu no
  1º envio (cota) e no 3º envio.
- campo `43` do turno trazia `"3.5 Flash Lite"` (nome de exibição do modelo naquele turno); com `Auto`,
  o modelo respondido no `hNvQHb` foi `"4 Hydrogen"` / `gemini-4-gluon`.

## Controle automático (validado)
- Envio por UI funcionou via CDP: foco no `div.ql-editor` + `document.execCommand('insertText')` +
  `Input.dispatchKeyEvent` Enter (trusted) **ou** click trusted no botão `aria-label="Enviar mensagem"`.
- Após o 1º envio o app **refez o turno sozinho** (nova sessão `count=0`, novo op0 maior, novo GET),
  e a resposta chegou no retry (segundo stream, 15 KB).
- 3º envio (resposta longa) ficou sem resposta: stream abortou depois do frame 4 e a cota
  (`VxUbXb`: "Você usou todos os seus pedidos para usar esse recurso. Sua cota será redefinida em breve.") limita.
- `GET signaler-pa.../punctual/multi-watch/channel` também aparece (18 B de frames) — canal irmão, não necessário.

## Implicações para a implementação
- O canal de resposta é observável por *hook de XHR* no próprio page context (não depende de Playwright):
  ler `responseText` incremental em `readystatechange`/`progress` e cortar os frames `<len>\n<JSON>`.
- Envio pode ser feito pela própria UI (validado) **ou** replicando o POST de 2 ops — o blob opaco do op0
  impede fabricá-lo do zero; para v1, capturar/reusar o op0 da própria página ou dirigir a UI.
- Autenticação: `Authorization: SAPISIDHASH <ts>_<hash>_u` (`X-Goog-AuthUser: 0`) + `X-Goog-Api-Key`
  (`<X-Goog-Api-Key-redigida>`) + cookie de sessão — no content script, o `fetch` com
  `credentials:'include'` herda o cookie; o header SAPISIDHASH precisaria ser recalculado.
