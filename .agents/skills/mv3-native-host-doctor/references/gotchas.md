# Gotchas Operacionais — MV3 + Native Messaging

1. **Ordem segura para limpar cache do Service Worker:** nunca apague `<perfil>/Default/{Service Worker,Code Cache,Cache}` com o Chromium rodando (mata o SW e deixa o host órfão segurando a porta local). Ordem correta: fechar navegador → confirmar porta livre → limpar cache → subir novamente.
2. **Reload da extensão vs aba aberta:** após clicar *Reload* em `chrome://extensions`, recarregue também a aba alvo se o content script tiver guard (`window.__geminiBridgeMain`).
3. **`stdout` do host é protocolo:** o launcher (`run-host.sh`), arquivos de `env` e `host.js` nunca podem imprimir texto livre em `stdout` (ele transporta frames 4-byte LE + JSON). Logs vão para `stderr` e arquivo.
4. **`zone.js` envolve XHR:** `XMLHttpRequest.prototype.send.toString()` não prova que o hook da extensão está ativo; teste por comportamento (ex.: propriedade estampada na instância).
5. **Proxy global e loopback:** ferramentas CLI e `httpx`/`curl` podem tentar rotear `127.0.0.1` via proxy. Sempre use `--noproxy 127.0.0.1,localhost` no `curl` e `NO_PROXY=127.0.0.1,localhost` em scripts.
6. **`pgrep -f` / `pkill -f`:** nunca passe um padrão presente na própria linha de comando (mata o próprio shell). Use `pgrep -x chromium` e valide `/proc/PID/cmdline`.
7. **AppImage `LD_LIBRARY_PATH`:** runtimes empacotados podem quebrar Node/curl/git; use `env -u LD_LIBRARY_PATH -u LD_PRELOAD`.
