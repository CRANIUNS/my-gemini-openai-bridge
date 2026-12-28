# Armadilhas Reais de Compatibilidade OpenAI SSE & Tool-Shim

Checklist extraído de bugs reais corrigidos em `gemini-openai-bridge`:

1. **Duplicação de deltas em SSE:** nunca re-emita `deltas.join('')` em `done` quando deltas já foram transmitidos durante o turno; isso duplica texto e fura scrubbers de streaming.
2. **Cauda duplicada ao acumular deltas + `scrub.flush()`:** ao reter saída para validar `tool_calls` ou `response_format`, use `outcome.text` (ou `deltas.join('')` limpo), nunca `deltas.join('') + scrub.flush()`.
3. **Atribuição tardia (`late`) em SSE:** se o upstream entregar resposta inteira só no `done` sem `delta` prévio, emita `outcome.text` antes de `finish_reason: "stop"` — caso contrário o stream fecha vazio.
4. **Exceção engolida em `settle()`:** erros de parsing (`invalid_tool_call`, `invalid_structured_output`) lançados dentro do callback de conclusão nunca podem escapar sem chamar `finishWithError()` e `res.end()`, ou a conexão HTTP trava indefinidamente.
5. **Campo `type: "function"` em SSE `tool_calls`:** SDKs estritos rejeitam chunks `delta.tool_calls[0]` sem `type: "function"`.
6. **Scrubber de tokens/URLs parciais:** cubra `http://` e `https://` com subdomínios variáveis (ex.: `lh3.googleusercontent.com/...`) quando o token pode vir partido entre deltas.
7. **Schema/regex do cliente em tool-shim:** limite `MAX_SCHEMA_DEPTH` e `MAX_PATTERN_LENGTH`, e envolva `new RegExp(...)` em `try/catch`.
8. **Hang em `node:test`:** registre `after()` no escopo de módulo (top-level), nunca dinamicamente dentro de um `test()` — falhas antes de `close()` deixam listeners pendentes.
