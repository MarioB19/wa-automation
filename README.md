# Vibe Conversa

Sales Automation OS para operar ventas por WhatsApp con flujos versionados,
vendedor con IA, análisis de comprobantes y control humano.

## Capacidades

- Sesión WhatsApp Business mediante OpenWA y QR.
- Shadow mode, closed loop, cobertura pública/allowlist y kill switch.
- Inbox, timeline, handoff humano y respuestas manuales.
- Outbox con vista previa, aprobación, cancelación e idempotencia.
- Constructor reusable de activadores, mensajes, tiempos y archivos.
- Entrega exacta 5/5 e instrucciones bancarias cifradas por flujo.
- Remarketing a las 2 y 23 horas; no existe seguimiento a 48 horas.
- Vendedor OpenAI limitado por la base de conocimiento de cada flujo.
- Análisis visual de comprobantes con salida estructurada.
- Separación entre aprobación documental y conciliación financiera manual.

## Arquitectura y base de datos

La aplicación utiliza **SQLite** mediante `better-sqlite3`. Es la opción adecuada
para una sola instancia porque simplifica los jobs, el outbox y la sesión sin
agregar infraestructura. En producción el archivo, la llave de cifrado, los
assets, los comprobantes y la sesión de WhatsApp viven en un volumen persistente.

Si en el futuro se ejecutan varias réplicas o varios números simultáneos, la
migración prevista es PostgreSQL más una cola distribuida. El dominio y los
flujos no dependen de SQLite.

```text
WhatsApp ↔ OpenWA ↔ Orquestador determinista ↔ SQLite
                         ├── OpenAI · vendedor
                         ├── OpenAI · comprobantes
                         └── Outbox / scheduler
Dashboard ↔ HTTPS ↔ API
```

## OpenAI

La integración usa Responses API y salidas estructuradas.

- El vendedor puede contestar dudas, rechazar, pedir handoff o reconocer una
  pregunta de pago.
- No puede avanzar compuertas, entregar archivos, compartir la CLABE, aprobar
  envíos ni cambiar estados directamente.
- El analizador extrae monto, moneda, fecha, banco, destinatario, terminación,
  referencia, estado visible y nivel de confianza.
- Después del modelo, un validador determinista decide `approved`, `retry` o
  `human_review`.
- `RECEIPT_APPROVED` es éxito operativo; sólo la auditoría humana produce
  `RECONCILED`.

La clave se configura exclusivamente como `OPENAI_API_KEY` dentro de `.env` o
del gestor de secretos del servidor. A diferencia de los datos de cobro, la
clave de OpenAI sí permanece en el entorno. Los valores `.env` están ignorados
por Git. Una clave recortada o placeholder se reporta como no configurada; para
validar el vendedor hay que observar un evento `ai.seller.completed`, no sólo
el healthcheck.

## Arranque local

```bash
npm install --legacy-peer-deps
npm install --prefix apps/dashboard
cp .env.example .env
npm run dev
```

Abre `http://localhost:3000`. El dashboard usa el proxy local para comunicarse
con la API en `127.0.0.1:8787`.

## Configurar IA por flujo

En **Flujos → Inteligencia** puedes:

- activar o desactivar el vendedor;
- elegir el modelo;
- definir personalidad e instrucciones;
- mantener una base de conocimiento autorizada;
- limitar la longitud de respuestas;
- activar el analizador multimodal;
- elegir su modelo y umbral de confianza.

Los modelos predeterminados son `gpt-5-nano`, configurables también mediante
`OPENAI_SELLER_MODEL` y `OPENAI_RECEIPT_MODEL`. El sistema evita IA para reglas
obvias, usa visión en detalle bajo y limita a 8 llamadas del vendedor por
contacto/hora. Un caso incierto pasa a revisión humana sin una segunda llamada.

## Configurar cobro por flujo

En **Flujos → Cobro** se definen banco, titular y CLABE de cada flujo. Estos
datos ya no se configuran con variables `PAYMENT_BANK`, `PAYMENT_HOLDER`,
`PAYMENT_CLABE` ni `PAYMENT_DESTINATION_LAST4`. La información se guarda cifrada
con la llave local del volumen persistente y la terminación se deriva
automáticamente de los últimos cuatro dígitos de la CLABE.

El mensaje de instrucciones conserva `{{BANK}}`, `{{HOLDER}}` y `{{CLABE}}`;
los valores se resuelven desde el perfil de cobro del flujo al preparar el
envío. La CLABE completa no se devuelve al dashboard después de guardarla.

## Cobertura de contactos

`CONTACT_POLICY=all_inbound` permite responder a cualquier chat individual que
escriba primero al número. No habilita mensajes en frío, grupos ni campañas
salientes. `CONTACT_POLICY=allowlist` conserva el modo de QA cerrado. En ambos
casos siguen aplicando Shadow mode, Preview, kill switch, opt-out e idempotencia.

## Prueba con teléfono

1. Usa un número secundario en WhatsApp Business para el bot.
2. Usa **Cualquier inbound** o agrega tu número personal a la allowlist de QA.
3. Mantén Shadow mode y kill switch encendido.
4. Presiona **Mostrar QR** y vincula el dispositivo.
5. Envía un mensaje desde tu teléfono y confirma que aparece sin respuesta.
6. Activa Closed loop + Revisión antes de enviar.
7. Recorre G1, G2 y G3; aprueba cada borrador.
8. Al llegar a pago, manda una imagen o PDF para probar el analizador.

## Despliegue permanente

La aplicación está preparada para un VPS Linux con Docker Compose, volumen
persistente, reinicio automático, HTTPS y contraseña de acceso. No conviene
separar sólo el dashboard en hosting serverless porque OpenWA necesita Chromium,
un proceso permanente y una sesión durable.

Consulta [DEPLOYMENT.md](./DEPLOYMENT.md) para el procedimiento y
[docs/CI-CD.md](./docs/CI-CD.md) para el pipeline autónomo a Google Cloud con
OIDC, IAP, healthcheck, respaldo y rollback. El despliegue real requiere un VPS
y un dominio bajo tu control.

El Centro de operaciones incluye un checklist de readiness. También puedes
validar el servidor con `npm run preflight`; en producción acepta `APP_URL`,
`APP_AUTH_USER` y `APP_AUTH_PASSWORD` como variables del comando.

## Calidad

```bash
npm run qa
npm run lint --prefix apps/dashboard
npm test --prefix apps/dashboard
ENV_FILE=.env.production.example docker compose --env-file .env.production.example config --quiet
```

## Riesgo de OpenWA

OpenWA es un transporte no oficial y arrastra dependencias antiguas con alertas
de seguridad. Mantén un número dedicado, kill switch, acceso privado
y copias del volumen. Para producción autorizada a mayor escala, sustituye el
adaptador por WhatsApp Cloud API sin cambiar el motor de flujos.

La versión fijada `@open-wa/wa-automate@4.76.0` sólo aplica
`customUserAgent` dentro de su rama `inDocker`. El adaptador activa esa rama y
usa por defecto un UA de escritorio Chrome/151, alineado con Chromium 151 de la
imagen. Si cambia la versión mayor del navegador, define un UA actual de una
sola línea en `OPENWA_CUSTOM_USER_AGENT` y repite la prueba QR/E2E.

No definas variables nativas `WA_*`: al activar `inDocker`, OpenWA las mezcla
después de las opciones de la aplicación y su conversión de booleanos interpreta
incluso `"false"` como verdadero. Vibe Conversa las rechaza antes de abrir el
navegador; usa únicamente las variables `OPENWA_*` documentadas aquí. No se
parchea `node_modules`, por lo que este workaround queda aislado en el adaptador.

`DATA_RETENTION_DAYS` purga únicamente los archivos y registros de comprobantes;
la retención de mensajes, eventos, contactos y outbox debe definirse antes de
tráfico público.
