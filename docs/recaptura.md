# Recaptura do canal (quando o protocolo mudar)

O parser de `extension/lib/gemini-wire.js` não foi escrito por tentativa: ele foi
derivado de uma captura da própria aba. Se um dia os caminhos protobuf mudarem, o
caminho é recapturar, não adivinhar.

## 1. Subir um navegador com porta de depuração

Use um **perfil separado** para a captura; assim você não mexe no perfil do dia a dia
e pode deixar a extensão fora dele.

```sh
env -u LD_LIBRARY_PATH -u LD_PRELOAD /usr/bin/chromium \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/.vibe/gemini-capture-profile" \
  --password-store=basic \
  --proxy-server=socks5://127.0.0.1:10809 \
  --no-first-run
```

- `--password-store=basic` evita o prompt de keyring do sistema, que trava a
  inicialização sem tela.
- `env -u LD_LIBRARY_PATH -u LD_PRELOAD` é obrigatório quando o comando é disparado de
  dentro de um runtime empacotado (AppImage): as bibliotecas injetadas derrubam o
  Chromium no startup.

Faça login em `https://gemini.google.com/app` **manualmente**, na janela aberta. A
captura não faz login, e os cookies do perfil são o que dá acesso ao canal.

## 2. Capturar

```sh
cd tools/capture
node cdp.js list                     # pegue o id da aba do Gemini
node cdp.js install <targetId>        # injeta observer.js no mundo MAIN
node cdp.js send <targetId> "diga apenas ok"
node cdp.js dump <targetId> /tmp/cap.json
```

`observer.js` escuta XHR/fetch (incluindo `onprogress`, que é onde o stream chega) e
guarda tudo em `window.__cap` e em `sessionStorage.__cap` — a cópia em sessionStorage
sobrevive a um reload da página.

## 3. Ler o resultado

`/tmp/cap.json` é uma lista de requisições com `url`, `method`, `body` e os `chunks`
recebidos. Para o framing, o que interessa é o `chunks` do `GET …&RID=rpc&TYPE=xmlhttp`:
cada chunk é texto puro no formato `<len>\n<payload><LF>`.

Fluxo rápido para achar o texto do assistente num dump novo:

```sh
node --test tests/*.test.js                     # as fixtures reais precisam continuar passando
node - <<'EOF'
const wire = require('./extension/lib/gemini-wire.js');
const fs = require('fs');
const cap = JSON.parse(fs.readFileSync('/tmp/cap.json', 'utf8'));
for (const r of cap.reqs || []) {
  if (!/RID=rpc|TYPE=xmlhttp/.test(r.url || '')) continue;
  const text = (r.chunks || []).join('');
  for (const f of wire.parseFrames(text).frames) {
    const t = wire.extractTurn(f.blob);
    if (t && (t.text || t.text === '')) console.log(f.seq, JSON.stringify(t));
  }
}
EOF
```

Se os caminhos do protobuf mudaram, o dump dos `fields()` em cada nível
(`wire` não exporta isso hoje) é o jeito de reencontrar o texto: procure o nível que
contém uma string UTF-8 igual à resposta que você viu na tela.

## 4. Ao terminar

- Atualize `tests/fixtures/` com o stream novo e ajuste `tests/wire.test.js` **antes**
  de mexer na extensão: os testes são o contrato.
- Registre em `docs/protocol.md` o que mudou e o que **não** foi confirmado.
