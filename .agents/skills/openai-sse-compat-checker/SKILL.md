---
name: openai-sse-compat-checker
description: Valida contratos OpenAI-compatible (/v1/models, /v1/chat/completions sync e SSE, tool_calls, response_format, erros 404/405/415) e detecta bugs comuns de streaming (duplicação de deltas, falta de type=function, SSE sem [DONE], exceções que travam socket). Use ao testar ou auditar servidores locais compatíveis com OpenAI.
---

# OpenAI SSE & Tool-Shim Checker

Execute o script zero-dependências `scripts/check_sse_contract.js` contra o endpoint alvo:

```sh
node .agents/skills/openai-sse-compat-checker/scripts/check_sse_contract.js \
  --base http://127.0.0.1:8765 --model gemini-auto
```

Opções úteis:
- `--with-tools`: valida também `tool_calls` em modo sync e SSE (`type: "function"`, `finish_reason: "tool_calls"`, JSON válido em `arguments`).
- `--token <SECRET>` ou `GEMINI_BRIDGE_TOKEN`: envia `Authorization: Bearer`.
- `--json`: saída estruturada para automação.

Quando encontrar falha de streaming, `tool_calls`, `response_format` ou testes HTTP travando no `node:test`, leia `references/pitfalls.md`.
