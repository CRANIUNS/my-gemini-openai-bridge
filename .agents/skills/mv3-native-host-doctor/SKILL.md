---
name: mv3-native-host-doctor
description: Diagnostica problemas de instalação e operação em extensões Chrome/Chromium MV3 com Native Messaging (allowed_origins, Ungoogled Chromium Flatpak, launcher executável, proxy loopback, LD_LIBRARY_PATH de AppImage e /health). Use quando o host não conectar, a extensão parecer desatualizada ou respostas sumirem.
---

# MV3 Native Host Doctor

Execute `scripts/doctor.js` antes de depurar manualmente:

```sh
node .agents/skills/mv3-native-host-doctor/scripts/doctor.js \
  --host com.vibe.gemini_bridge --extension-dir ./extension --check-health
```

Opções:
- `--json`: saída estruturada.
- `--port <N>`: porta loopback (padrão `8765`).
- Sem `--check-health`: verifica apenas ambiente, ID da extensão e manifests `NativeMessagingHosts`.

Para ordem segura de limpeza de cache do Service Worker, armadilha de `zone.js`, `stdout` de Native Messaging e `pgrep -f`, leia `references/gotchas.md`.
