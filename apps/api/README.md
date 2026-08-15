# Vibe Conversa API

API operativa del experimento/P﻿OC para atender leads de WhatsApp. El flujo puede
gestionarse por JSON sin entrar al dashboard. Este mecanismo está pensado para
repetir cambios y despliegues controlados; no convierte OpenWA en una integración
oficial ni elimina sus riesgos.

## Configuración de flujos como código

Archivos de referencia:

- `flow-config.schema.json`: contrato JSON v1.
- `flow-config.example.json`: configuración completa con los 9 assets.
- `../../scripts/flow-config.mjs`: cliente CLI para local y producción.

La configuración es idempotente por `flowId` o, si éste no viene, por `slug`:

- aplicar dos veces el mismo estado no crea otra versión;
- un borrador exportado incluye `expectedDraftVersion` para detectar escrituras
  concurrentes;
- un reintento idéntico sigue siendo válido aunque su número esperado ya sea
  antiguo;
- publicar requiere preflight del flujo y el flag explícito `--publish`;
- crear o clonar genera sólo un borrador. Ninguna ruta de creación publica sin
  pasar por `/publish` o `/apply` con preflight.

### Seguridad de secretos

- La exportación nunca devuelve la CLABE guardada ni rutas internas de assets.
- `payment.clabe` es write-only. En archivos versionados usa
  `${PAYMENT_CLABE}` y suministra el valor como variable de entorno.
- Banco, titular y terminación pueden aparecer en la plantilla; no se consideran
  credenciales. Si el repositorio es público, también pueden sustituirse con
  `${PAYMENT_BANK}` y `${PAYMENT_HOLDER}`.
- La CLABE y los paths vacíos de una plantilla exportada significan “conservar
  el valor existente” al aplicarla al mismo flujo.
- La contraseña del panel se lee desde `VIBE_API_PASSWORD`; no se acepta como
  argumento para evitar que termine en el historial del shell.
- Las respuestas de validate/apply sólo incluyen metadatos y checks; nunca
  devuelven el payload bancario.

No guardes el archivo ya interpolado con secretos ni imprimas las variables en
logs de CI.

## Uso rápido

Local:

```bash
export VIBE_API_URL=http://127.0.0.1:8787
node scripts/flow-config.mjs export --flow costura-acuerdo-v2 --out /tmp/costura-flow.json
node scripts/flow-config.mjs validate --file /tmp/costura-flow.json
node scripts/flow-config.mjs apply --file /tmp/costura-flow.json --dry-run
node scripts/flow-config.mjs apply --file /tmp/costura-flow.json
node scripts/flow-config.mjs preflight
```

Producción detrás de HTTPS + Basic Auth:

```bash
export VIBE_API_URL=https://chat.inovaris.online
export VIBE_API_USER=admin
read -s VIBE_API_PASSWORD
export VIBE_API_PASSWORD

node scripts/flow-config.mjs export --flow costura-acuerdo-v2 --out /tmp/costura-flow.json
node scripts/flow-config.mjs validate --file /tmp/costura-flow.json
node scripts/flow-config.mjs apply --file /tmp/costura-flow.json
node scripts/flow-config.mjs apply --file /tmp/costura-flow.json --publish
```

`apply` sin `--publish` guarda un borrador. `--dry-run` no escribe en la API ni
carga archivos. `--publish` es la única orden del CLI que puede activar la nueva
versión.

Para un flujo nuevo o para llevar el archivo a otro ambiente, elimina `flowId` y
`expectedDraftVersion`; el `slug` será la llave estable.

### Assets

`assetFiles` contiene paths locales relativos al JSON. El CLI los carga antes de
guardar, completa los paths privados que necesita el servidor y nunca los manda
al repositorio como paths absolutos. Los uploads son content-addressed por SHA-256:
repetir el mismo archivo reutiliza el blob existente.

Los 9 IDs obligatorios son:

```text
audio_1, mockup, offer, audio_2, core_1, core_2, core_3, core_4, core_5
```

## Endpoints auditados

| Método | Ruta | Función | Mutación |
|---|---|---|---|
| `GET` | `/api/flows` | Lista versiones y slugs | No |
| `GET` | `/api/flows/:id` | Editor sanitizado; CLABE vacía | No |
| `GET` | `/api/flows/:id-or-slug/export` | Plantilla portátil sanitizada | No |
| `POST` | `/api/flows/validate` | Valida JSON, concurrencia y preflight | No |
| `POST` | `/api/flows/apply` | Upsert idempotente; publica sólo con `publish: true` | Sí |
| `POST` | `/api/assets` | Carga privada content-addressed | Sí |
| `POST` | `/api/flows/:id/publish` | Publica sólo si pasa preflight | Sí |
| `POST` | `/api/flows/:id/simulate` | Vista previa segura | No |
| `GET` | `/api/readiness` | Preflight completo servidor/teléfono | No |

Ejemplo API directo, sin mostrar credenciales:

```bash
curl --fail --silent --show-error \
  --user "$VIBE_API_USER:$VIBE_API_PASSWORD" \
  -H 'content-type: application/json' \
  --data-binary @/tmp/costura-flow.json \
  "$VIBE_API_URL/api/flows/validate"
```

Para `apply`, cambia únicamente el endpoint a `/api/flows/apply`. Conserva
`publish: false` en el JSON durante QA y usa el CLI con `--publish` para el paso
explícito de promoción.

## Contrato de apply

Campos del sobre:

```json
{
  "configVersion": 1,
  "flowId": "opcional-en-el-mismo-ambiente",
  "expectedDraftVersion": 3,
  "flow": {},
  "publish": false,
  "dryRun": false
}
```

Respuestas importantes:

- `200`: válido/aplicado; revisa `changed`, `saved`, `published` y `preflight`.
- `400`: esquema, contenido o preflight inválido.
- `409`: conflicto de versión o slug; vuelve a exportar antes de mezclar cambios.

`deploymentReadiness` acompaña validate/apply y mantiene separados el estado del
servidor y el del teléfono. Publicar un flujo no desactiva el kill switch, no
cambia Shadow/Closed loop y no conecta WhatsApp.

## Validación técnica

```bash
npm run typecheck
npx vitest run tests/flow-config.test.ts
npm test
npm run build:api
```
