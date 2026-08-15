# Despliegue permanente de Vibe Conversa

## Destino recomendado

Un VPS Ubuntu con al menos 2 vCPU, 4 GB de RAM y 30 GB de disco. Esta forma de
hosting mantiene Chromium, OpenWA, scheduler y SQLite funcionando continuamente.

## Requisitos

- dominio o subdominio apuntando a la IP del VPS;
- Docker Engine con Compose;
- puertos 80 y 443 abiertos;
- repositorio clonado en el servidor;
- número dedicado de WhatsApp Business.

## Configuración

1. Copia `.env.production.example` como `.env.production` y restringe su lectura:

   ```bash
   install -m 600 .env.production.example .env.production
   ```
2. Configura `APP_DOMAIN` en `.env.production`. Los datos bancarios no van en
   el archivo de entorno: se definen por flujo desde el dashboard. Mantén
   `CONTACT_POLICY=all_inbound` para atención pública o usa `allowlist` durante
   el QA. El modelo económico predeterminado es `gpt-5-nano`. Conserva
   `OPENWA_CUSTOM_USER_AGENT` alineado con la versión mayor de Chromium de la
   imagen (actualmente Chrome/151) y no agregues variables nativas `WA_*`.
3. Configura la contraseña del panel y la clave OpenAI sin exponerlas en el
   historial de la terminal:

   ```bash
   python3 scripts/configure-production-secrets.py
   ```

   El asistente oculta ambos valores, genera el hash de Caddy y conserva
   permisos `0600` en `.env.production`. Como alternativa manual, genera el
   hash de acceso con:

   ```bash
   docker run --rm caddy:2-alpine caddy hash-password --plaintext 'TU_PASSWORD'
   ```

4. Guarda el resultado entre comillas simples en `ADMIN_PASSWORD_HASH`; así los
   caracteres `$` del hash no se interpretan al cargar el archivo.
5. Valida configuración, construye y arranca:

   ```bash
   docker compose --env-file .env.production config --quiet
   docker compose --env-file .env.production build --pull
   docker compose --env-file .env.production up -d
   ```

6. Abre el dominio e inicia sesión. En **Flujos → Cobro**, configura banco,
   titular y CLABE para cada flujo. La CLABE se guarda cifrada y la terminación
   se deriva automáticamente de sus últimos cuatro dígitos; no se configura por
   separado. Después, en **Flujos → Archivos**, carga los 9 archivos requeridos
   y publica la versión. Verifica también que el mensaje bancario conserve
   `{{BANK}}`, `{{HOLDER}}` y `{{CLABE}}`; sus valores se resuelven desde el
   perfil de cobro del flujo.
7. Ejecuta el preflight y, cuando el servidor esté listo, escanea el QR.

> `env_file:` alimenta al contenedor, pero no interpola el dominio ni las
> credenciales de Caddy. Por eso `--env-file .env.production` es obligatorio en
> todos los comandos Compose.

## Validación de salida

Ejecuta el preflight contra el dominio protegido sin imprimir secretos:

```bash
APP_URL=https://conversa.tudominio.com \
APP_AUTH_USER=brandon \
APP_AUTH_PASSWORD='TU_PASSWORD' \
npm run preflight
```

Ese comando se ejecuta desde una laptop con este repositorio y Node.js. Si el
VPS sólo tiene Docker, puedes validar internamente la aplicación (sin probar
Caddy/TLS) con:

```bash
docker compose --env-file .env.production exec -T app \
  node scripts/preflight.mjs http://127.0.0.1:8787
```

El panel muestra el mismo checklist. Primero debe quedar **Servidor listo**;
después conecta el número para obtener **E2E con teléfono listo**. La verificación
funcional es:

1. kill switch encendido, Preview y allowlist;
2. mensaje desde un segundo teléfono en Shadow, sin respuesta;
3. Closed loop, desactivar kill switch y aprobar manualmente G1;
4. recorrer G1 → G2 → G3 → entrega 5/5;
5. esperar el delay configurado y confirmar que sale la CLABE correcta;
6. enviar comprobante y revisar el evento `receipt.ai_completed`;
7. conciliar o rechazar manualmente desde la conversación;
8. reiniciar `app` y comprobar que OpenWA reconecta con la sesión persistida.

## Persistencia

El volumen `vibe_conversa_data` contiene:

- base SQLite;
- llave AES local;
- sesión OpenWA;
- assets de los flujos;
- comprobantes procesados.

No recrees el volumen en una actualización. Realiza un respaldo antes de cada
cambio importante:

```bash
docker compose --env-file .env.production stop app
sudo install -d -m 700 /var/backups/vibe-conversa
docker run --rm -v vibe-conversa_vibe_conversa_data:/data:ro \
  -v /var/backups/vibe-conversa:/backup alpine \
  tar czf "/backup/vibe-conversa-data-$(date +%Y%m%d-%H%M%S).tgz" -C /data .
docker compose --env-file .env.production start app
```

El respaldo contiene sesión, comprobantes, base y llave local: nunca lo guardes
en el repositorio. Cifra la copia offsite y prueba la restauración en un volumen
separado antes de abrir el número al público.

## Actualización y CI/CD

Producción usa releases inmutables enviados por GitHub Actions a través de
Google IAP. Un CI exitoso de `main` despliega automáticamente; la VM no guarda
un token de GitHub y GitHub no guarda los secretos de la aplicación. Antes del
cambio se respalda el volumen y un fallo de salud restaura la imagen anterior.

El bootstrap único, variables, rollback y diagnóstico están documentados en
[docs/CI-CD.md](./docs/CI-CD.md). No uses `git pull && docker compose up --build`
después de habilitar el pipeline: mezclar ambos caminos rompe la trazabilidad
del SHA activo.

## Controles obligatorios

- Mantén el kill switch encendido durante el primer enlace.
- Conserva Preview hasta completar el E2E real.
- No publiques 3000 ni 8787 directamente.
- Restringe SSH por llave y activa firewall.
- Nunca guardes `.env.production` ni el volumen en Git.
- Revisa manualmente todo pago antes de marcarlo `RECONCILED`.
- Recuerda que este despliegue opera un POC experimental con OpenWA, no un canal
  oficial o definitivo para WhatsApp.
